using System.Globalization;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Primitives;
using Vrtti.Server;

// Configuration comes from the environment only. The server is one process with one
// user; a settings file would add a second place to look.
var token = Environment.GetEnvironmentVariable("VRTTI_TOKEN");
if (string.IsNullOrWhiteSpace(token))
{
    Console.Error.WriteLine(
        "VRTTI_TOKEN is not set. The server refuses to start without it, because an "
        + "empty token would let anyone register a device.");
    Console.Error.WriteLine("Generate one with: openssl rand -hex 32");
    return 1;
}

var dbPath = Environment.GetEnvironmentVariable("VRTTI_DB") is { Length: > 0 } configuredDb
    ? configuredDb
    : "./data/vrtti.db";

var origins = (Environment.GetEnvironmentVariable("VRTTI_ORIGINS") is { Length: > 0 } configuredOrigins
        ? configuredOrigins
        : "https://urza.github.io")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

// One revision carries a whole document. 10 MB is far above any text file a person
// edits by hand, and it stops a single request from filling the disk.
const long maxBodyBytes = 10L * 1024 * 1024;

var builder = WebApplication.CreateBuilder(args);
// The console is the log (`docker logs`). One line per entry with the time, and no
// line for each request or each outgoing call: those were six lines per sync request,
// and they buried the model log (Model.cs) and the start lines. Their warnings stay.
builder.Logging.AddSimpleConsole(options =>
{
    options.SingleLine = true;
    options.TimestampFormat = "yyyy-MM-dd HH:mm:ss ";
});
builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
builder.Logging.AddFilter("System.Net.Http.HttpClient", LogLevel.Warning);
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = maxBodyBytes);
builder.Services.AddSingleton(new Db(dbPath));
// TryAdd: the tests register a clock of their own first, to expire a join code.
builder.Services.TryAddSingleton(TimeProvider.System);
builder.Services.AddSingleton<FileStore>();
// The user's language model for "Add diacritics (vllm)" and "Ask model (vllm)", if VRTTI_MODEL_URL is set.
builder.Services.AddSingleton(ModelSettings.FromEnvironment());
builder.Services.AddSingleton<ModelCheckCache>();
// InfiniteTimeSpan disables HttpClient's 100 s default so Model.cs owns every timeout
// (30 s for a diacritics paragraph, 4 min for a whole-note custom prompt).
builder.Services.AddHttpClient<DiacriticsModel>(client => client.Timeout = Timeout.InfiniteTimeSpan);
builder.Services.AddCors(options => options.AddDefaultPolicy(policy => policy
    .WithOrigins(origins)
    // X-Vrtti-* headers name model callers for the log; Tus-* and Upload-* headers support
    // cross-origin resumable attachment uploads to /api/tus.
    .WithHeaders(
        "Authorization", "Content-Type",
        "X-Vrtti-Device", "X-Vrtti-Run", "X-Vrtti-Part",
        "Tus-Resumable", "Upload-Length", "Upload-Metadata", "Upload-Offset",
        "Upload-Concat", "Upload-Defer-Length", "X-HTTP-Method-Override")
    .WithExposedHeaders(
        "Location", "Upload-Offset", "Upload-Length", "Tus-Resumable",
        "Tus-Version", "Tus-Max-Size", "Tus-Extension", "Upload-Expires", "Upload-Metadata")
    .WithMethods("GET", "POST", "DELETE", "HEAD", "PATCH", "OPTIONS")));

var app = builder.Build();

// CORS runs before the token check for two reasons. A preflight request carries no
// Authorization header, so the check would answer it with 401 and the browser would
// never send the real request. And a 401 needs the CORS headers too, or the browser
// hides the status from the client.
app.UseCors();

// Two kinds of bearer token (architecture.md section 27). The server token only
// registers the first device: with it, POST /api/devices and nothing else. Every other
// request carries a device token, and the server knows the device from its hash.
var serverToken = Encoding.UTF8.GetBytes(token);
app.Use(async (context, next) =>
{
    var request = context.Request;
    var path = request.Path;
    var open = !path.StartsWithSegments("/api")
        || path.StartsWithSegments("/api/health")
        || path.StartsWithSegments("/api/version")
        || path.StartsWithSegments("/api/status")
        // The new device has no token yet; the join code is its proof.
        || (HttpMethods.IsPost(request.Method) && IsExactly(path, "/api/joins/redeem"));
    if (open)
    {
        await next(context);
        return;
    }

    var bearer = BearerOf(request.Headers.Authorization);
    if (bearer is null)
    {
        await Unauthorized(context, "unauthorized");
        return;
    }

    // Constant-time compare. A normal comparison stops at the first wrong byte, so the
    // response time tells an attacker how many leading bytes are right, and the token
    // falls byte by byte. FixedTimeEquals always reads both buffers.
    if (CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(bearer), serverToken))
    {
        if (HttpMethods.IsPost(request.Method) && IsExactly(path, "/api/devices"))
        {
            context.Items[Auth.ServerTokenKey] = true;
            await next(context);
            return;
        }

        // The upgrade relies on this answer: a device that still holds the server token
        // learns that it must register or join (architecture.md section 27).
        await Unauthorized(context, "a device token is required");
        return;
    }

    var db = context.RequestServices.GetRequiredService<Db>();
    if (path.StartsWithSegments("/api/model")
        || path.StartsWithSegments("/api/tus")
        || path.StartsWithSegments("/api/files"))
    {
        // Model calls and media streams can stay open for seconds or minutes on slow links,
        // so close the SQLite auth connection right away instead of holding it across I/O.
        using var authConn = db.Open();
        if (Devices.ByTokenHash(authConn, Devices.HashToken(bearer)) is not { } streamCaller)
        {
            await Unauthorized(context, "unauthorized");
            return;
        }

        context.Items[typeof(Caller)] = streamCaller;
    }
    else
    {
        var conn = context.GetConnection(db);
        if (Devices.ByTokenHash(conn, Devices.HashToken(bearer)) is not { } caller)
        {
            await Unauthorized(context, "unauthorized");
            return;
        }

        context.Items[typeof(Caller)] = caller;
    }

    await next(context);
});

var api = app.MapGroup("/api");

// No auth: a monitor or a reverse proxy must be able to see the server is alive.
api.MapGet("/health", () => Results.Ok(new { ok = true }));

// The build stamp is the UTC minute of the build, set in the project file. No auth: it
// exists to check that a deploy took, and that check is easiest from a plain browser tab.
var build = long.Parse(typeof(Program).Assembly
    .GetCustomAttributes<AssemblyMetadataAttribute>()
    .First(attribute => attribute.Key == "BuildStamp").Value!);
api.MapGet("/version", () => Results.Ok(new { build, files = true }));

var startedAt = DateTimeOffset.UtcNow;
var uptime = System.Diagnostics.Stopwatch.StartNew();
var statusJson = new JsonSerializerOptions
{
    PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    WriteIndented = true,
    // Response is application/json (never embedded in HTML); keeps <host> and apostrophes
    // readable in raw curl or browser output instead of \u003C / \u0027 escapes.
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
};

// No auth: lets the operator open /api/status in a browser tab or curl to inspect server,
// database, CORS, and vLLM health without a device token. Always returns HTTP 200 so a
// reverse proxy or CDN never replaces the diagnostic JSON body with a generic error page.
api.MapGet("/status", async (HttpContext context, Db db, DiacriticsModel model, TimeProvider clock) =>
{
    context.Response.Headers.CacheControl = "no-store";

    DatabaseDiagnostic database;
    try
    {
        // Close the SQLite connection before the live vLLM HTTP check below.
        using var conn = db.Open();
        database = Db.Diagnose(conn);
    }
    catch (Exception e)
    {
        app.Logger.LogError(e, "status database check failed");
        database = new DatabaseDiagnostic(false, 0, 0, 0, $"{e.GetType().Name}: database check failed");
    }

    var vllm = await model.Diagnose();
    // A sync-only server (no VRTTI_MODEL_* variables) is healthy when its database works;
    // once any VRTTI_MODEL_* variable is set, top-level ok also requires vLLM to be ready.
    var ok = database.Ok && (!model.HasConfigurationInput || vllm.Ready);

    return Results.Json(new ServerStatusResponse(
        Ok: ok,
        Build: build,
        ServerTime: UtcIso(clock.GetUtcNow()),
        StartedAt: UtcIso(startedAt),
        UptimeSeconds: (long)uptime.Elapsed.TotalSeconds,
        CorsOrigins: origins,
        Database: database,
        Vllm: vllm), statusJson);
});

DeviceApi.Map(api);
SpaceApi.Map(api);
IntroductionApi.Map(api);
FileEndpoints.Map(app, api);

// Behind the token, unlike /version: whether a model exists is nobody else's business.
// "diacritics" and "prompt" say only that a model is set, and the app shows the vLLM
// actions on it even when the model does not answer now: vLLM can start after the app.
// "state" is a live check (Model.cs, Check) for Settings and for curl.
api.MapGet("/model", async (DiacriticsModel model) =>
{
    if (!model.Available)
    {
        return Results.Ok(new { diacritics = false, prompt = false });
    }

    var check = await model.Check();
    return Results.Ok(new { diacritics = true, prompt = true, name = model.Name, state = check.State, served = check.Served, why = check.Why });
});

// One paragraph in, the same paragraph with diacritics out (.work/mixed-spellcheck/plan.md).
// The client sends many of these at once; the model batches them.
// Two log lines for each paragraph, with counts and states only, never text: "asked"
// shows a request that hangs at the model, and the second line says how it ended.
api.MapPost("/model/diacritics", async (DiacriticsModel model, DiacriticsRequest request, HttpContext context, ILogger<DiacriticsModel> log) =>
{
    if (!model.Available)
    {
        return Results.NotFound(new ErrorResponse("no model"));
    }

    if (request.Text is null)
    {
        return Results.BadRequest(new ErrorResponse("text is required"));
    }

    var (device, run, part) = DiacriticsModel.Caller(context.Request.Headers);
    if (request.Text.Length > DiacriticsModel.MaxChars)
    {
        log.LogWarning("diacritics run {Run} from {Device}: paragraph {Part} refused, {Chars} characters is above the limit",
            run, device, part, request.Text.Length);
        return Results.Json(new ErrorResponse("text too long"), statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    log.LogInformation("diacritics run {Run} from {Device}: paragraph {Part} asked, {Chars} characters",
        run, device, part, request.Text.Length);
    var answer = await model.AddDiacritics(request.Text, context.RequestAborted);
    var outcome = answer.Text is null ? answer.Outcome : $"{answer.Outcome}, {DiacriticsModel.Difference(request.Text, answer.Text)}";

    // After the response is out, so "relayed" means the device got it. A device that
    // closed the app during the call shows here too, with the time it waited.
    context.Response.OnCompleted(() =>
    {
        var left = context.RequestAborted.IsCancellationRequested;
        var level = left || answer.Text is null ? LogLevel.Warning : LogLevel.Information;
        // A device that left during the model call is already in the outcome.
        var relay = !left ? (answer.Text is null ? "502 relayed" : "relayed")
            : answer.Outcome.StartsWith("the device left") ? "not relayed" : "not relayed, the device left";
        log.Log(level, "diacritics run {Run} paragraph {Part}: {Outcome}, {Relay}", run, part, outcome, relay);
        return Task.CompletedTask;
    });

    return answer.Text is null
        ? Results.Json(new ErrorResponse("the model did not answer"), statusCode: StatusCodes.Status502BadGateway)
        : Results.Ok(new DiacriticsResponse(answer.Text));
});

// Custom prompt on a selection or a whole note ("Ask model (vllm)").
// Logs character counts, device, timing, and relay state only, never the prompt, note, or answer.
api.MapPost("/model/prompt", async (DiacriticsModel model, PromptRequest request, HttpContext context, ILogger<DiacriticsModel> log) =>
{
    if (!model.Available)
    {
        return Results.NotFound(new ErrorResponse("no model"));
    }

    if (string.IsNullOrWhiteSpace(request.Prompt))
    {
        return Results.BadRequest(new ErrorResponse("prompt is required"));
    }

    if (string.IsNullOrWhiteSpace(request.Text))
    {
        return Results.BadRequest(new ErrorResponse("text is required"));
    }

    var (device, run, _) = DiacriticsModel.Caller(context.Request.Headers);
    if (request.Prompt.Length > DiacriticsModel.MaxPromptChars)
    {
        log.LogWarning("prompt run {Run} from {Device}: refused, {Chars} prompt characters is above the limit",
            run, device, request.Prompt.Length);
        return Results.Json(new ErrorResponse("prompt too long"), statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    if (request.Text.Length > DiacriticsModel.MaxPromptTextChars)
    {
        log.LogWarning("prompt run {Run} from {Device}: refused, {Chars} text characters is above the limit",
            run, device, request.Text.Length);
        return Results.Json(new ErrorResponse("text too long"), statusCode: StatusCodes.Status413PayloadTooLarge);
    }

    log.LogInformation("prompt run {Run} from {Device}: asked, {PromptChars} prompt characters, {Chars} text characters",
        run, device, request.Prompt.Length, request.Text.Length);
    var answer = await model.AskPrompt(request.Prompt, request.Text, context.RequestAborted);
    var outcome = answer.Text is null ? answer.Outcome : $"{answer.Outcome}, {answer.Text.Length} characters out";

    context.Response.OnCompleted(() =>
    {
        var left = context.RequestAborted.IsCancellationRequested;
        var level = left || answer.Text is null ? LogLevel.Warning : LogLevel.Information;
        var relay = !left ? (answer.Text is null ? "502 relayed" : "relayed")
            : answer.Outcome.StartsWith("the device left") ? "not relayed" : "not relayed, the device left";
        log.Log(level, "prompt run {Run}: {Outcome}, {Relay}", run, outcome, relay);
        return Task.CompletedTask;
    });

    return answer.Text is null
        ? Results.Json(new ErrorResponse("the model did not answer"), statusCode: StatusCodes.Status502BadGateway)
        : Results.Ok(new PromptResponse(answer.Text));
});

api.MapGet("/changes", (HttpContext context, Db db, long? since, int? limit, string? spaces, int? content) =>
{
    var caller = context.Caller();
    var from = since is > 0 ? since.Value : 0;
    var take = Math.Clamp(limit ?? 200, 1, 500);
    var includeContent = content != 0;
    var names = (spaces ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    if (!names.All(SpaceLog.IsSpaceName))
    {
        return Results.BadRequest(new ErrorResponse(SpaceLog.BadSpaceName));
    }

    var conn = context.GetConnection(db);
    var readable = SpaceLog.Readable(conn, caller.Id);
    // "spaces=a,b" narrows the caller's spaces; it never widens them. Absent or empty
    // means all of them.
    if (names.FirstOrDefault(name => !readable.Contains(name)) is { } foreign)
    {
        return Results.Json(new ErrorResponse($"not a member of {foreign}"), statusCode: 403);
    }

    IReadOnlyCollection<string> wanted = names.Length > 0 ? names.ToHashSet() : readable;
    var (changes, more) = Revisions.Changes(conn, from, take, wanted, includeContent);

    // An empty page must not move the cursor backward, so it keeps the old value.
    var next = changes.Count > 0 ? changes[^1].Seq : from;
    // A row that moved the document into a space the caller cannot read only says that
    // the document left.
    var visible = changes.Select(c => readable.Contains(c.Space) ? c : Revisions.WithoutSecrets(c)).ToList();
    return Results.Ok(new ChangesResponse(visible, next, more));
});

api.MapPost("/docs/{id}/revisions", async (HttpContext context, Db db, FileStore fileStore, TimeProvider clock, string id, PushRequest request) =>
{
    var caller = context.Caller();
    if (request.Kind is not ("text" or "deleted" or "detached"))
    {
        return Results.BadRequest(new ErrorResponse("kind must be text, deleted or detached"));
    }

    if (request.Space is not { } space || !SpaceLog.IsSpaceName(space))
    {
        return Results.BadRequest(new ErrorResponse(SpaceLog.BadSpaceName));
    }

    // Every registered device reads and writes the keyring space, removed devices too. So
    // it holds exactly two documents under fixed ids, the keyring record and the shared
    // settings, and never a tombstone: any other document there would reach each device
    // as a note.
    var reserved = id is SpaceLog.KeyringDoc or SpaceLog.SettingsDoc;
    if (reserved != (space == SpaceLog.Keyring))
    {
        return Results.BadRequest(new ErrorResponse("only the keyring and the shared settings live in keyring"));
    }

    if (space == SpaceLog.Keyring && request.Kind != "text")
    {
        return Results.BadRequest(new ErrorResponse("a document of the keyring space cannot be removed"));
    }

    // The keyring record is the one document that skips the plain-text check: it holds
    // public keys and device names. The shared settings hold the user's own words, which
    // come from the notes, so they are an age file like a note.
    if (id != SpaceLog.KeyringDoc && Sealed.Check(request.Kind, request.Content, request.Meta) is { } refused)
    {
        return Results.BadRequest(new ErrorResponse(refused));
    }

    // The meta object is stored as the exact JSON text the client sent.
    var meta = request.Meta is { ValueKind: not (JsonValueKind.Null or JsonValueKind.Undefined) } value
        ? value.GetRawText()
        : null;
    var serverTime = clock.GetUtcNow().ToUnixTimeMilliseconds();

    var conn = context.GetConnection(db);
    // BEGIN IMMEDIATE (deferred: false) takes the write lock before the first read. With a
    // deferred transaction two concurrent pushes could both read the same current revision
    // and then race for rev + 1; one would fail on the UNIQUE(doc_id, rev) constraint.
    using var transaction = conn.BeginTransaction(deferred: false);

    var readable = SpaceLog.Readable(conn, caller.Id);
    // Read only the header from the covering index; the full body is needed on 409 alone.
    var head = Revisions.CurrentHead(conn, id);
    // 404 and not 403: a device outside the space must not learn that the note exists.
    if (head is not null && !readable.Contains(head.Space))
    {
        return Results.NotFound(new ErrorResponse("unknown document"));
    }

    if (!readable.Contains(space))
    {
        return Results.Json(new ErrorResponse($"not a member of {space}"), statusCode: 403);
    }

    var currentRev = head?.Rev ?? 0;
    if (request.BaseRev is { } claimed && claimed != currentRev)
    {
        // The client pushed against a revision that is no longer current. It gets the
        // current one back and resolves the conflict locally (architecture.md section 3).
        return Results.Json(new ConflictResponse(Revisions.Current(conn, id)), statusCode: 409);
    }

    var rev = currentRev + 1;
    var prevSpace = head is not null && head.Space != space ? head.Space : null;
    var seq = Revisions.Insert(
        conn, id, rev, request.Kind, request.Content, meta,
        caller.Id, request.ClientTime, serverTime, space, prevSpace);

    // Update active blob references only when the push is a tombstone or explicitly
    // sends meta.files. Older clients pushing text without meta.files preserve existing refs.
    if (request.Kind is "deleted" or "detached")
    {
        FileStore.UpdateDocRefs(conn, id, [], serverTime);
    }
    else if (FileStore.TryReadMetaFiles(request.Meta, out var fileIds))
    {
        FileStore.UpdateDocRefs(conn, id, fileIds, serverTime);
    }

    transaction.Commit();

    await fileStore.MaybeRunCleanupAsync(context.RequestAborted);
    return Results.Created($"/api/docs/{id}/revisions/{rev}", new PushResponse(rev, seq));
});

api.MapGet("/docs/{id}", (HttpContext context, Db db, string id) =>
{
    var conn = context.GetConnection(db);
    var change = Revisions.Current(conn, id);
    return change is null || !SpaceLog.Readable(conn, context.Caller().Id).Contains(change.Space)
        ? Results.NotFound(new ErrorResponse("unknown document"))
        : Results.Ok(change);
});

api.MapGet("/docs/{id}/revisions", (HttpContext context, Db db, string id) =>
{
    var conn = context.GetConnection(db);
    var readable = SpaceLog.Readable(conn, context.Caller().Id);
    var head = Revisions.CurrentHead(conn, id);
    return head is null || !readable.Contains(head.Space)
        ? Results.NotFound(new ErrorResponse("unknown document"))
        : Results.Ok(Revisions.History(conn, id, readable));
});

api.MapGet("/docs/{id}/revisions/{rev:long}", (HttpContext context, Db db, string id, long rev) =>
{
    var conn = context.GetConnection(db);
    var readable = SpaceLog.Readable(conn, context.Caller().Id);
    var head = Revisions.CurrentHead(conn, id);
    var change = head is not null && readable.Contains(head.Space) ? Revisions.One(conn, id, rev) : null;
    return change is null || !readable.Contains(change.Space)
        ? Results.NotFound(new ErrorResponse("unknown revision"))
        : Results.Ok(change);
});

api.MapDelete("/docs/{id}/revisions", (HttpContext context, Db db, string id, long? below) =>
{
    // "below" is required on purpose: a purge without a bound would be "delete the
    // history", and a typo in a query string should not do that.
    if (below is null)
    {
        return Results.BadRequest(new ErrorResponse("below is required"));
    }

    var conn = context.GetConnection(db);
    var head = Revisions.CurrentHead(conn, id);
    if (head is not null && !SpaceLog.Readable(conn, context.Caller().Id).Contains(head.Space))
    {
        return Results.NotFound(new ErrorResponse("unknown document"));
    }

    return Results.Ok(new PurgeResponse(Revisions.Purge(conn, id, below.Value)));
});

// One model check at the start, so `docker logs` shows a wrong VRTTI_MODEL_URL or
// VRTTI_MODEL_NAME right after `docker run`. Not awaited: vLLM may be slow or down,
// and the sync server must start anyway.
app.Lifetime.ApplicationStarted.Register(() => _ = Task.Run(async () =>
{
    using var scope = app.Services.CreateScope();
    var model = scope.ServiceProvider.GetRequiredService<DiacriticsModel>();
    if (model.Available)
    {
        await model.Check(logAlways: true);
    }
    else if (model.ConfigError is { } configError)
    {
        var log = scope.ServiceProvider.GetRequiredService<ILogger<DiacriticsModel>>();
        log.LogWarning("model check: {Error} (VRTTI_MODEL_URL={Url})", configError, model.DisplayUrl);
    }
}));

app.Run();
return 0;

static string UtcIso(DateTimeOffset time) =>
    time.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

static string? BearerOf(StringValues header)
{
    var value = header.Count == 1 ? header[0] : null;
    return value is not null && value.StartsWith("Bearer ", StringComparison.Ordinal)
        ? value["Bearer ".Length..]
        : null;
}

static bool IsExactly(PathString path, string expected) =>
    path.StartsWithSegments(expected, out var rest) && !rest.HasValue;

static Task Unauthorized(HttpContext context, string error)
{
    context.Response.StatusCode = StatusCodes.Status401Unauthorized;
    return context.Response.WriteAsJsonAsync(new ErrorResponse(error));
}

// WebApplicationFactory<Program> in the test project needs a public Program type.
public partial class Program;
