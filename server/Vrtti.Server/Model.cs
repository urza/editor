using System.Globalization;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Vrtti.Server;

/// <summary>
/// Where the user's language model is (<c>VRTTI_MODEL_*</c>). <c>Url</c> is null when
/// <c>VRTTI_MODEL_URL</c> is unset or invalid; <c>ConfigError</c> distinguishes the two so
/// <c>GET /api/status</c> and the startup log can report a bad URL instead of crashing on boot.
/// </summary>
public record ModelSettings(
    Uri? Url,
    string? RawUrl,
    string? ConfigError,
    string Name,
    bool NameConfigured,
    string? Key)
{
    public bool HasKey => Key is not null;

    public static ModelSettings FromEnvironment()
    {
        var rawUrl = Environment.GetEnvironmentVariable("VRTTI_MODEL_URL");
        var rawName = Environment.GetEnvironmentVariable("VRTTI_MODEL_NAME");
        var rawKey = Environment.GetEnvironmentVariable("VRTTI_MODEL_KEY");

        var nameConfigured = !string.IsNullOrWhiteSpace(rawName);
        var name = nameConfigured ? rawName!.Trim() : "default";
        var key = rawKey is { Length: > 0 } ? rawKey : null;

        if (string.IsNullOrWhiteSpace(rawUrl))
        {
            return new ModelSettings(null, null, null, name, nameConfigured, key);
        }

        var trimmed = rawUrl.Trim();
        // Surrounding quotes in a Docker --env-file (`VRTTI_MODEL_URL="http://..."`) arrive
        // literally in the process environment, where Uri.TryCreate rejects them. Report the
        // exact mistake instead of throwing at startup.
        if ((trimmed.StartsWith('"') && trimmed.EndsWith('"'))
            || (trimmed.StartsWith('\'') && trimmed.EndsWith('\'')))
        {
            return new ModelSettings(
                null,
                RedactUrlText(trimmed),
                "VRTTI_MODEL_URL contains literal quotes; remove the quotes in your env file or docker flag.",
                name,
                nameConfigured,
                key);
        }

        if (!Uri.TryCreate(trimmed.TrimEnd('/') + "/", UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https")
            || string.IsNullOrEmpty(uri.Host))
        {
            return new ModelSettings(
                null,
                RedactUrlText(trimmed),
                "VRTTI_MODEL_URL must be an absolute http:// or https:// URL.",
                name,
                nameConfigured,
                key);
        }

        return new ModelSettings(uri, StripUserInfo(uri).ToString(), null, name, nameConfigured, key);
    }

    // Strips user:pass@ before a URL enters /api/status or a log line, in case an operator
    // put basic-auth credentials in VRTTI_MODEL_URL instead of VRTTI_MODEL_KEY.
    public static Uri StripUserInfo(Uri uri) =>
        string.IsNullOrEmpty(uri.UserInfo)
            ? uri
            : new UriBuilder(uri) { UserName = "", Password = "" }.Uri;

    static string RedactUrlText(string text)
    {
        var clean = new string(text.Where(c => !char.IsControl(c)).ToArray());
        var schemeEnd = clean.IndexOf("://", StringComparison.Ordinal);
        if (schemeEnd < 0)
        {
            return clean;
        }

        var authorityStart = schemeEnd + 3;
        var pathStart = clean.IndexOfAny(['/', '?', '#'], authorityStart);
        var authorityEnd = pathStart < 0 ? clean.Length : pathStart;
        var at = clean.LastIndexOf('@', authorityEnd - 1, authorityEnd - authorityStart);
        return at < 0 ? clean : string.Concat(clean.AsSpan(0, authorityStart), clean.AsSpan(at + 1));
    }
}

/// <summary>
/// "Add diacritics (vllm)" and "Ask model (vllm)": relays user-triggered requests to an
/// OpenAI-compatible chat endpoint (vLLM) and returns the answer.
/// </summary>
/// <remarks>
/// Diacritics uses a fixed instruction so the client can verify that only diacritics
/// changed. Custom prompts go through <see cref="AskPrompt"/> behind the same device-token
/// check, with a system frame that separates the instruction from the note text.
/// <para>
/// No note text, prompt text, or answer text ever goes into a log or an error message.
/// The server otherwise never reads the text of a note; these two endpoints are the only
/// exceptions, and only on the user's explicit command.
/// </para>
/// </remarks>
public sealed partial class DiacriticsModel(HttpClient http, ModelSettings settings, ModelCheckCache cache, ILogger<DiacriticsModel> log)
{
    // A paragraph, not a note: the diacritics client sends one request per paragraph.
    public const int MaxChars = 20_000;

    // Ask model (vllm) can send a whole note, not only one paragraph.
    public const int MaxPromptChars = 20_000;
    public const int MaxPromptTextChars = 200_000;

    // A guard against a model that hangs, not an expected time: one paragraph takes a
    // second or two on a local model.
    static readonly TimeSpan Timeout = TimeSpan.FromSeconds(30);

    // Translating or rewriting a whole note on a local GPU can take minutes; stays inside
    // the client's 5-minute LIMITS.model and cancels at once if the user presses Stop.
    static readonly TimeSpan PromptTimeout = TimeSpan.FromMinutes(4);

    static readonly JsonSerializerOptions ChatJsonOptions = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    const string Instruction =
        "Doplň do českého textu chybějící diakritiku (háčky a čárky). Neměň nic jiného: "
        + "žádná slova, pořadí, interpunkci, mezery, velká písmena ani formátování. "
        + "Anglická slova, jména, kód a odkazy nech beze změny. "
        + "Odpověz pouze upraveným textem, bez úvodu a bez vysvětlení.";

    const string PromptInstruction =
        "Follow the instruction below on the text in the user message. "
        + "Reply with the result only, without preambles or explanations unless the instruction asks for them.";

    public bool Available => settings.Url is not null;

    public bool HasConfigurationInput =>
        settings.Url is not null || settings.ConfigError is not null || settings.NameConfigured || settings.HasKey;

    public string Name => settings.Name;

    public string? ConfigError => settings.ConfigError;

    public string? DisplayUrl => settings.RawUrl;

    // The check asks only for the model list: it answers in milliseconds, needs no
    // model work, and finds the two usual mistakes (a wrong address, a wrong name).
    static readonly TimeSpan CheckTimeout = TimeSpan.FromSeconds(3);

    // GET /api/model and GET /api/status check live, and every app window asks /api/model
    // at its start. The cache keeps open tabs or public status polls from becoming a stream
    // of calls to vLLM.
    static readonly TimeSpan CheckFresh = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Whether vLLM answers and serves the configured name. Logs the result when it
    /// differs from the last one, or always with <paramref name="logAlways"/> (the
    /// check at the server start, so <c>docker logs</c> shows a mistake at once).
    /// </summary>
    public async Task<ModelCheck> Check(bool logAlways = false)
    {
        if (!logAlways && cache.Last is { } fresh && DateTime.UtcNow - fresh.At < CheckFresh)
        {
            return fresh;
        }

        await cache.Gate.WaitAsync();
        try
        {
            if (!logAlways && cache.Last is { } last && DateTime.UtcNow - last.At < CheckFresh)
            {
                return last;
            }

            var watch = System.Diagnostics.Stopwatch.StartNew();
            ModelCheck result;
            int? httpStatus = null;
            try
            {
                using var timeout = new CancellationTokenSource(CheckTimeout);
                using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(settings.Url!, "models"));
                if (settings.Key is not null)
                {
                    request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", settings.Key);
                }

                using var response = await http.SendAsync(request, timeout.Token);
                httpStatus = (int)response.StatusCode;
                if (!response.IsSuccessStatusCode)
                {
                    result = new ModelCheck("not answering", [], $"vLLM answered {httpStatus}", httpStatus, watch.ElapsedMilliseconds, DateTime.UtcNow);
                }
                else
                {
                    var body = await response.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
                    if (!body.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array)
                    {
                        result = new ModelCheck(
                            "not answering",
                            [],
                            "HTTP 200 without an OpenAI 'data' model list",
                            httpStatus,
                            watch.ElapsedMilliseconds,
                            DateTime.UtcNow);
                    }
                    else
                    {
                        var served = data.EnumerateArray()
                            .Select(model => model.ValueKind == JsonValueKind.Object && model.TryGetProperty("id", out var id) ? id.GetString() ?? "" : "")
                            .Where(id => id.Length > 0)
                            .ToArray();
                        result = served.Contains(settings.Name)
                            ? new ModelCheck("answers", served, null, httpStatus, watch.ElapsedMilliseconds, DateTime.UtcNow)
                            : new ModelCheck("name not served", served, null, httpStatus, watch.ElapsedMilliseconds, DateTime.UtcNow);
                    }
                }
            }
            catch (Exception e) when (e is HttpRequestException or OperationCanceledException
                                          or JsonException or KeyNotFoundException or InvalidOperationException)
            {
                // Use InnerException.Message and ScrubEndpoint: HttpRequestException.Message
                // appends "(host:port)", which would leak the private vLLM IP or hostname on
                // the unauthenticated GET /api/status endpoint.
                var rawWhy = e switch
                {
                    OperationCanceledException => $"no answer in {CheckTimeout.TotalSeconds:0} s",
                    JsonException when httpStatus is not null => $"HTTP {httpStatus} body is not valid JSON",
                    _ => $"{e.GetType().Name}: {e.InnerException?.Message ?? e.Message}",
                };
                result = new ModelCheck("not answering", [], ScrubEndpoint(rawWhy), httpStatus, watch.ElapsedMilliseconds, DateTime.UtcNow);
            }

            var previous = cache.Last;
            cache.Last = result;
            if (logAlways || previous?.State != result.State)
            {
                LogCheck(result, watch.ElapsedMilliseconds);
            }

            return result;
        }
        finally
        {
            cache.Gate.Release();
        }
    }

    /// <summary>
    /// Builds the public <c>vllm</c> block of <c>GET /api/status</c>: whether a model is
    /// configured, whether vLLM answers, and what to change when something fails. Never
    /// exposes <c>VRTTI_MODEL_URL</c> (its IP, host, or port) or <c>VRTTI_MODEL_KEY</c>.
    /// </summary>
    public async Task<VllmDiagnostic> Diagnose()
    {
        if (!Available)
        {
            if (settings.ConfigError is { } configError)
            {
                return new VllmDiagnostic(
                    Configured: false,
                    Reachable: false,
                    Ready: false,
                    State: "invalid url",
                    UrlConfigured: true,
                    Model: settings.Name,
                    ModelNameConfigured: settings.NameConfigured,
                    ApiKeyConfigured: settings.HasKey,
                    ServedModels: [],
                    HttpStatus: null,
                    LatencyMs: null,
                    CheckedAt: null,
                    Cached: false,
                    Error: configError,
                    Hint: "Set VRTTI_MODEL_URL to a full http:// or https:// URL without quotes, for example http://<vllm-host>:8000/v1.");
            }

            var missingHint = settings.NameConfigured || settings.HasKey
                ? "VRTTI_MODEL_NAME or VRTTI_MODEL_KEY is set, while VRTTI_MODEL_URL is missing. Add -e VRTTI_MODEL_URL=http://<vllm-host>:8000/v1."
                : "Pass -e VRTTI_MODEL_URL=http://<vllm-host>:8000/v1 and -e VRTTI_MODEL_NAME=<model> to the sync server.";

            return new VllmDiagnostic(
                Configured: false,
                Reachable: false,
                Ready: false,
                State: "not configured",
                UrlConfigured: false,
                Model: settings.Name,
                ModelNameConfigured: settings.NameConfigured,
                ApiKeyConfigured: settings.HasKey,
                ServedModels: [],
                HttpStatus: null,
                LatencyMs: null,
                CheckedAt: null,
                Cached: false,
                Error: "VRTTI_MODEL_URL is not set.",
                Hint: missingHint);
        }

        var previous = cache.Last;
        var check = await Check();
        var cached = ReferenceEquals(previous, check);
        var displayBase = ModelSettings.StripUserInfo(settings.Url!);
        var checkedAt = check.At.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

        var (reachable, ready, error, hint) = check.State switch
        {
            "answers" => (true, true, (string?)null, (string?)null),
            "name not served" => (
                true,
                false,
                check.Served.Length == 0
                    ? "vLLM answered, but returned an empty model list."
                    : $"vLLM answers, but does not serve \"{settings.Name}\".",
                check.Served.Length switch
                {
                    0 => "Check that vLLM finished loading its model.",
                    1 => $"Set VRTTI_MODEL_NAME={check.Served[0]} on the sync server.",
                    _ => $"Set VRTTI_MODEL_NAME to one of: {string.Join(", ", check.Served)}.",
                }),
            _ => (false, false, check.Why, HintForFailure(displayBase, check)),
        };

        return new VllmDiagnostic(
            Configured: true,
            Reachable: reachable,
            Ready: ready,
            State: check.State,
            UrlConfigured: true,
            Model: settings.Name,
            ModelNameConfigured: settings.NameConfigured,
            ApiKeyConfigured: settings.HasKey,
            ServedModels: check.Served,
            HttpStatus: check.HttpStatus,
            LatencyMs: check.LatencyMs,
            CheckedAt: checkedAt,
            Cached: cached,
            Error: error,
            Hint: hint);
    }

    string HintForFailure(Uri displayBase, ModelCheck check)
    {
        if (check.HttpStatus is 401 or 403)
        {
            return settings.HasKey
                ? "vLLM rejected VRTTI_MODEL_KEY. Check that it matches vLLM's --api-key."
                : "vLLM requires an API key. Set VRTTI_MODEL_KEY on the sync server.";
        }

        if (check.HttpStatus == 404)
        {
            return !displayBase.AbsolutePath.EndsWith("/v1/", StringComparison.OrdinalIgnoreCase)
                ? "VRTTI_MODEL_URL does not end with /v1. Append /v1 so the server queries /v1/models."
                : "GET <VRTTI_MODEL_URL>/models returned 404. Check that an OpenAI-compatible vLLM server listens at VRTTI_MODEL_URL.";
        }

        if (check.HttpStatus == 200)
        {
            return "GET <VRTTI_MODEL_URL>/models returned HTTP 200 without an OpenAI model list. Check that VRTTI_MODEL_URL points to vLLM's /v1 API and not a web page.";
        }

        if (check.HttpStatus is not null)
        {
            return $"GET <VRTTI_MODEL_URL>/models returned HTTP {check.HttpStatus}. Check vLLM and any reverse proxy in front of it.";
        }

        if (displayBase.IsLoopback && File.Exists("/.dockerenv"))
        {
            return "VRTTI_MODEL_URL points to localhost inside Docker, which is the sync server container itself. Use the vLLM host IP or host.docker.internal.";
        }

        return "Check that vLLM is running, listening on a non-loopback address, and reachable from the sync server.";
    }

    string ScrubEndpoint(string text)
    {
        if (settings.Url is { } uri)
        {
            var baseStr = ModelSettings.StripUserInfo(uri).ToString();
            text = text.Replace(baseStr, "<VRTTI_MODEL_URL>/", StringComparison.OrdinalIgnoreCase);
            text = text.Replace(baseStr.TrimEnd('/'), "<VRTTI_MODEL_URL>", StringComparison.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(uri.Authority))
            {
                text = text.Replace($" ({uri.Authority})", "", StringComparison.OrdinalIgnoreCase);
                text = text.Replace(uri.Authority, "<vllm-host>", StringComparison.OrdinalIgnoreCase);
            }

            if (!string.IsNullOrEmpty(uri.Host))
            {
                text = text.Replace(uri.Host, "<vllm-host>", StringComparison.OrdinalIgnoreCase);
            }
        }

        return text;
    }

    void LogCheck(ModelCheck check, long ms)
    {
        var displayUrl = ModelSettings.StripUserInfo(settings.Url!);
        switch (check.State)
        {
            case "answers":
                log.LogInformation("model check: {Url} answers, \"{Name}\" is served ({Ms} ms)", displayUrl, settings.Name, ms);
                break;
            case "name not served":
                log.LogWarning("model check: {Url} answers, but it does not serve \"{Name}\"; it serves {Served}",
                    displayUrl, settings.Name, string.Join(", ", check.Served.Select(name => $"\"{name}\"")));
                break;
            default:
                log.LogWarning("model check: {Url} is not answering ({Why})", displayUrl, check.Why);
                break;
        }
    }

    /// <summary>
    /// The answer of the model (null when it failed or took too long), and one line on
    /// what happened, for the log. The line never holds text of the note.
    /// </summary>
    public Task<ModelAnswer> AddDiacritics(string text, CancellationToken aborted) =>
        // The answer has the length of the input. Czech runs at about one token per
        // two to three characters, so this leaves room and still stops a model that
        // does not stop.
        SendChat(Instruction, text, temperature: 0, maxTokens: text.Length + 64, Timeout, aborted);

    /// <summary>
    /// Run a custom prompt on the given note text or selection. Neither the prompt, the
    /// text, nor the answer ever enters the returned outcome string.
    /// </summary>
    public Task<ModelAnswer> AskPrompt(string prompt, string text, CancellationToken aborted) =>
        // Putting the instruction in the system message keeps the user message as pure note
        // text, with no wrapper tags or delimiters that the model might echo back.
        // Low temperature keeps translations faithful while still letting "Ask again" with
        // the same prompt offer an alternative phrasing.
        // maxTokens is null (omitted) on purpose: vLLM rejects a request with HTTP 400 when
        // prompt_tokens + max_tokens exceeds max_model_len, and omitting max_tokens lets
        // vLLM use the remaining context window automatically.
        SendChat($"{PromptInstruction}\n\nInstruction:\n{prompt}", text, temperature: 0.3, maxTokens: null, PromptTimeout, aborted);

    async Task<ModelAnswer> SendChat(string systemContent, string userContent, double temperature, int? maxTokens, TimeSpan limit, CancellationToken aborted)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew();
        string Seconds() => $"{watch.Elapsed.TotalSeconds:0.00} s";
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(aborted);
        timeout.CancelAfter(limit);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(settings.Url!, "chat/completions"))
        {
            // A body with a Content-Length: JsonContent streams it chunked, and not every
            // OpenAI-compatible server reads a chunked request.
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                model = settings.Name,
                temperature,
                max_tokens = maxTokens,
                // Qwen3 and similar models think aloud by default; vLLM passes this to the
                // chat template, and templates that do not know it ignore it.
                chat_template_kwargs = new { enable_thinking = false },
                messages = new object[]
                {
                    new { role = "system", content = systemContent },
                    new { role = "user", content = userContent },
                },
            }, ChatJsonOptions), System.Text.Encoding.UTF8, "application/json"),
        };
        if (settings.Key is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", settings.Key);
        }

        try
        {
            using var response = await http.SendAsync(request, timeout.Token);
            if (!response.IsSuccessStatusCode)
            {
                return new ModelAnswer(null, $"model {(int)response.StatusCode} in {Seconds()}");
            }

            var body = await response.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
            var content = body.GetProperty("choices")[0].GetProperty("message").GetProperty("content").GetString();
            var cleaned = content is null ? null : ThinkBlock().Replace(content, "");
            // A reasoning model that exhausts its token budget inside <think>…</think> leaves
            // nothing after the closing tag; returning "" as 200 OK would let Replace wipe a note.
            return string.IsNullOrWhiteSpace(cleaned)
                ? new ModelAnswer(null, $"model 200 in {Seconds()} with no text")
                : new ModelAnswer(cleaned, $"model 200 in {Seconds()}");
        }
        catch (OperationCanceledException) when (aborted.IsCancellationRequested)
        {
            return new ModelAnswer(null, $"the device left after {Seconds()}");
        }
        catch (OperationCanceledException)
        {
            return new ModelAnswer(null, $"no model answer in {limit.TotalSeconds:0} s");
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or KeyNotFoundException
                                      or InvalidOperationException or IndexOutOfRangeException)
        {
            // The kind and the message of the failure, never the text of the note: an
            // exception message here can only name the connection or the JSON shape.
            return new ModelAnswer(null, $"model call failed after {Seconds()}: {e.GetType().Name}: {e.InnerException?.Message ?? e.Message}");
        }
    }

    /// <summary>
    /// How much the model changed, as counts only: "same length, 9 letters changed" or
    /// "other length". The client rejects an answer of another length (checkAnswer), so
    /// "other length" in the log means the model broke the format.
    /// </summary>
    public static string Difference(string sent, string answer)
    {
        sent = sent.Normalize(System.Text.NormalizationForm.FormC);
        answer = answer.Normalize(System.Text.NormalizationForm.FormC);
        if (sent.Length != answer.Length)
        {
            return "other length";
        }

        var changed = sent.Where((c, i) => c != answer[i]).Count();
        return $"same length, {changed} {(changed == 1 ? "letter" : "letters")} changed";
    }

    /// <summary>
    /// Who asked, from the headers the app sends (X-Vrtti-Device, -Run, -Part). The
    /// values come from the device, so they are cleaned before they reach the log: no
    /// control characters (a newline would forge a log line), and a short length.
    /// A client without the headers (an old build) still works and shows as "?".
    /// </summary>
    public static (string Device, string Run, string Part) Caller(IHeaderDictionary headers)
    {
        static string Clean(string? value, int max)
        {
            if (string.IsNullOrWhiteSpace(value)) return "?";
            // The app sends the device name URI-encoded: fetch() refuses a header with
            // characters outside Latin-1, and a name can hold any letter.
            try { value = Uri.UnescapeDataString(value); } catch (UriFormatException) { }
            var clean = new string(value.Where(c => !char.IsControl(c)).ToArray()).Trim();
            return clean.Length == 0 ? "?" : clean.Length > max ? clean[..max] : clean;
        }

        return (Clean(headers["X-Vrtti-Device"], 40), Clean(headers["X-Vrtti-Run"], 8), Clean(headers["X-Vrtti-Part"], 11));
    }

    // A model that thinks aloud anyway puts it first, in one block.
    [GeneratedRegex(@"^\s*<think>.*?</think>\s*", RegexOptions.Singleline)]
    private static partial Regex ThinkBlock();
}

/// <summary>
/// The result of a model check. <c>State</c> is "answers", "not answering" or "name not
/// served"; <c>Why</c> says why it is not answering.
/// </summary>
public record ModelCheck(string State, string[] Served, string? Why, int? HttpStatus, long LatencyMs, DateTime At);

/// <summary>The answer text (null on a failure) and one log line on what happened.</summary>
public record ModelAnswer(string? Text, string Outcome);

/// <summary>
/// The last check, for the whole server. DiacriticsModel is a typed HttpClient, and the
/// container makes a new one for each request, so it can not keep the result itself.
/// </summary>
public sealed class ModelCheckCache
{
    // Serializes cold-cache probes so concurrent /api/status or /api/model hits share one
    // outgoing GET /models call to vLLM.
    public SemaphoreSlim Gate { get; } = new(1, 1);

    public ModelCheck? Last { get; set; }
}
