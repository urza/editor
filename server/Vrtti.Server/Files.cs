using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Core.Features;
using Microsoft.Data.Sqlite;
using tusdotnet;
using tusdotnet.Models;
using tusdotnet.Models.Configuration;
using tusdotnet.Models.Expiration;
using tusdotnet.Stores;

namespace Vrtti.Server;

/// <summary>
/// Owns encrypted attachment blobs on disk (<c>files/</c> and <c>tus-temp/</c> next to the
/// SQLite database) and their head-reference tracking in <c>files</c> and <c>doc_files</c>.
/// </summary>
public sealed class FileStore
{
    /// <summary>50 MB plaintext cap plus encryption overhead (AES-256-GCM adds 28 bytes).</summary>
    public const long MaxUploadBytes = 50L * 1024 * 1024 + 64 * 1024;

    static readonly long UnusedRetentionMs = (long)TimeSpan.FromDays(30).TotalMilliseconds;
    static readonly long OrphanRetentionMs = (long)TimeSpan.FromHours(24).TotalMilliseconds;
    static readonly long CleanupIntervalMs = (long)TimeSpan.FromHours(24).TotalMilliseconds;

    readonly Db _db;
    readonly TimeProvider _clock;
    readonly ILogger<FileStore> _log;
    readonly object _cleanupGate = new();
    long _lastCleanupMs = long.MinValue;

    public string FilesDir { get; }
    public string TusTempDir { get; }

    public FileStore(Db db, TimeProvider clock, ILogger<FileStore> log)
    {
        _db = db;
        _clock = clock;
        _log = log;
        FilesDir = Path.Combine(db.DataDir, "files");
        TusTempDir = Path.Combine(db.DataDir, "tus-temp");
        Directory.CreateDirectory(FilesDir);
        Directory.CreateDirectory(TusTempDir);
    }

    /// <summary>True when <paramref name="value"/> is a 32-char lowercase hex blob id (128-bit random).</summary>
    public static bool IsFileId(string? value) =>
        value is { Length: 32 } && value.All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f'));

    /// <summary>
    /// Reads <c>meta.files</c> when present. Returns false when the field is absent so callers
    /// keep existing <c>doc_files</c> rows for older clients that push text-only revisions.
    /// </summary>
    public static bool TryReadMetaFiles(JsonElement? meta, out List<string> fileIds)
    {
        fileIds = [];
        if (meta is not { ValueKind: JsonValueKind.Object } obj
            || !obj.TryGetProperty("files", out var filesProp)
            || filesProp.ValueKind != JsonValueKind.Array)
        {
            return false;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in filesProp.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String
                && item.GetString() is { } id
                && IsFileId(id)
                && seen.Add(id))
            {
                fileIds.Add(id);
            }
        }

        return true;
    }

    public string BlobPath(string id)
    {
        if (!IsFileId(id))
        {
            throw new ArgumentException("invalid file id", nameof(id));
        }

        return Path.Combine(FilesDir, id);
    }

    /// <summary>Records an uploaded blob in SQLite. Safe to call again for an existing id.</summary>
    public static void RecordUpload(SqliteConnection conn, string id, long size, long now)
    {
        using var cmd = Db.Command(
            conn,
            """
            INSERT OR IGNORE INTO files (id, size, created_at, unused_since)
            VALUES ($id, $size, $now, NULL)
            """,
            ("$id", id),
            ("$size", size),
            ("$now", now));
        cmd.ExecuteNonQuery();
    }

    /// <summary>
    /// Replaces <paramref name="docId"/>'s active blob references inside the push transaction,
    /// marking newly unreferenced blobs with <c>unused_since</c> and clearing it on restored blobs.
    /// </summary>
    public static void UpdateDocRefs(
        SqliteConnection conn,
        string docId,
        IReadOnlyCollection<string> nextIds,
        long now)
    {
        var previous = new HashSet<string>(StringComparer.Ordinal);
        using (var read = Db.Command(conn, "SELECT file_id FROM doc_files WHERE doc_id = $doc", ("$doc", docId)))
        using (var reader = read.ExecuteReader())
        {
            while (reader.Read())
            {
                previous.Add(reader.GetString(0));
            }
        }

        var next = new HashSet<string>(nextIds, StringComparer.Ordinal);

        foreach (var removed in previous)
        {
            if (next.Contains(removed))
            {
                continue;
            }

            using var del = Db.Command(
                conn,
                "DELETE FROM doc_files WHERE doc_id = $doc AND file_id = $file",
                ("$doc", docId),
                ("$file", removed));
            del.ExecuteNonQuery();

            // Only stamp unused_since when zero live documents reference this blob.
            using var mark = Db.Command(
                conn,
                """
                UPDATE files
                SET unused_since = $now
                WHERE id = $file
                  AND unused_since IS NULL
                  AND NOT EXISTS (SELECT 1 FROM doc_files WHERE file_id = $file)
                """,
                ("$now", now),
                ("$file", removed));
            mark.ExecuteNonQuery();
        }

        foreach (var added in next)
        {
            if (!previous.Contains(added))
            {
                using var ins = Db.Command(
                    conn,
                    "INSERT OR IGNORE INTO doc_files (doc_id, file_id) VALUES ($doc, $file)",
                    ("$doc", docId),
                    ("$file", added));
                ins.ExecuteNonQuery();
            }

            // A blob restored from 30-day Trash becomes referenced again and must not be reaped.
            using var clear = Db.Command(
                conn,
                "UPDATE files SET unused_since = NULL WHERE id = $file AND unused_since IS NOT NULL",
                ("$file", added));
            clear.ExecuteNonQuery();
        }
    }

    /// <summary>
    /// Runs at most once every 24 hours: deletes blobs unused for over 30 days, blobs that stayed
    /// unreferenced for 24 hours after upload, and expired partial tus uploads.
    /// </summary>
    public async Task MaybeRunCleanupAsync(CancellationToken ct)
    {
        var now = _clock.GetUtcNow().ToUnixTimeMilliseconds();
        lock (_cleanupGate)
        {
            if (_lastCleanupMs != long.MinValue && now - _lastCleanupMs < CleanupIntervalMs)
            {
                return;
            }

            _lastCleanupMs = now;
        }

        try
        {
            var unusedCutoff = now - UnusedRetentionMs;
            var orphanCutoff = now - OrphanRetentionMs;
            var candidates = new List<string>();

            using (var conn = _db.Open())
            {
                using (var find = Db.Command(
                    conn,
                    """
                    SELECT id FROM files
                    WHERE (unused_since IS NOT NULL AND unused_since < $unusedCutoff)
                       OR (unused_since IS NULL
                           AND created_at < $orphanCutoff
                           AND NOT EXISTS (SELECT 1 FROM doc_files WHERE file_id = files.id))
                    """,
                    ("$unusedCutoff", unusedCutoff),
                    ("$orphanCutoff", orphanCutoff)))
                using (var reader = find.ExecuteReader())
                {
                    while (reader.Read())
                    {
                        candidates.Add(reader.GetString(0));
                    }
                }

                var deletedBlobs = 0;
                foreach (var id in candidates)
                {
                    // Delete the DB row with the unreferenced guard first so a concurrent Restore
                    // from Trash that re-adds doc_files can never lose its disk file.
                    // Keep `unused_since IS NULL` on the 24h orphan branch so blobs moved to
                    // 30-day Trash (unused_since set) are never reaped as 24h orphans.
                    using var del = Db.Command(
                        conn,
                        """
                        DELETE FROM files
                        WHERE id = $id
                          AND ((unused_since IS NOT NULL AND unused_since < $unusedCutoff)
                               OR (unused_since IS NULL AND created_at < $orphanCutoff))
                          AND NOT EXISTS (SELECT 1 FROM doc_files WHERE file_id = $id)
                        """,
                        ("$id", id),
                        ("$unusedCutoff", unusedCutoff),
                        ("$orphanCutoff", orphanCutoff));
                    if (del.ExecuteNonQuery() != 1)
                    {
                        continue;
                    }

                    DeleteFileQuietly(BlobPath(id));
                    deletedBlobs++;
                }

                if (deletedBlobs > 0)
                {
                    _log.LogInformation("file cleanup: removed {Count} expired blob(s)", deletedBlobs);
                }
            }

            var tusExpired = await new TusDiskStore(TusTempDir, false).RemoveExpiredFilesAsync(ct);
            if (tusExpired > 0)
            {
                _log.LogInformation("file cleanup: removed {Count} expired partial tus upload(s)", tusExpired);
            }
        }
        catch (OperationCanceledException)
        {
            // Request aborted mid-cleanup; allow the next push to retry instead of skipping a day.
            lock (_cleanupGate)
            {
                _lastCleanupMs = long.MinValue;
            }
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "file cleanup failed");
        }
    }

    static void DeleteFileQuietly(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (FileNotFoundException)
        {
        }
        catch (DirectoryNotFoundException)
        {
        }
    }
}

/// <summary>Tus upload endpoint (<c>/api/tus</c>) and blob download endpoint (<c>GET /api/files/{id}</c>).</summary>
public static class FileEndpoints
{
    const MetadataParsingStrategy MetadataStrategy = MetadataParsingStrategy.AllowEmptyValues;

    static string? Meta(Dictionary<string, Metadata> metadata, string key) =>
        metadata.TryGetValue(key, out var value) ? value.GetString(Encoding.UTF8) : null;

    public static void Map(WebApplication app, RouteGroupBuilder api)
    {
        app.MapTus("/api/tus", httpContext =>
        {
            var authed = httpContext.Items.ContainsKey(typeof(Caller));
            var store = httpContext.RequestServices.GetRequiredService<FileStore>();
            var db = httpContext.RequestServices.GetRequiredService<Db>();
            var clock = httpContext.RequestServices.GetRequiredService<TimeProvider>();

            // Kestrel's default MinDataRate (240 B/s over 5 s) kills cellular handovers mid-PATCH.
            // Authenticated uploads get a 1 B/s floor with a 2-minute grace period (ported from Yap).
            if (authed && httpContext.Features.Get<IHttpMinRequestBodyDataRateFeature>() is { } minRate)
            {
                minRate.MinDataRate = new MinDataRate(bytesPerSecond: 1, gracePeriod: TimeSpan.FromMinutes(2));
            }

            // Revision JSON pushes keep Kestrel's 10 MB cap; tus requests allow up to the blob cap.
            if (authed && httpContext.Features.Get<IHttpMaxRequestBodySizeFeature>() is { } maxBody)
            {
                maxBody.MaxRequestBodySize = FileStore.MaxUploadBytes;
            }

            return Task.FromResult(new DefaultTusConfiguration
            {
                Store = new TusDiskStore(store.TusTempDir, false),
                MaxAllowedUploadSizeInBytesLong = FileStore.MaxUploadBytes,
                MetadataParsingStrategy = MetadataStrategy,
                // Fix upload length at creation time so tusdotnet enforces the 50 MB cap upfront;
                // CreationDeferLength bypassed size caps on PATCH in tusdotnet 2.11/2.12.
                AllowedExtensions = TusExtensions.All.Except(TusExtensions.CreationDeferLength),
                Expiration = new SlidingExpiration(TimeSpan.FromHours(24)),
                Events = new Events
                {
                    OnAuthorizeAsync = eventContext =>
                    {
                        if (HttpMethods.IsOptions(eventContext.HttpContext.Request.Method))
                        {
                            return Task.CompletedTask;
                        }

                        if (!authed)
                        {
                            eventContext.FailRequest(HttpStatusCode.Unauthorized, "unauthorized");
                        }

                        return Task.CompletedTask;
                    },
                    OnBeforeCreateAsync = eventContext =>
                    {
                        if (eventContext.UploadLength <= 0)
                        {
                            eventContext.FailRequest(HttpStatusCode.BadRequest, "file is empty");
                            return Task.CompletedTask;
                        }

                        if (eventContext.UploadLength > FileStore.MaxUploadBytes)
                        {
                            eventContext.FailRequest(HttpStatusCode.RequestEntityTooLarge, "file is too large");
                            return Task.CompletedTask;
                        }

                        var fileId = Meta(eventContext.Metadata, "fileId");
                        if (!FileStore.IsFileId(fileId))
                        {
                            eventContext.FailRequest(HttpStatusCode.BadRequest, "fileId must be 32 lowercase hex characters");
                            return Task.CompletedTask;
                        }

                        return Task.CompletedTask;
                    },
                    OnFileCompleteAsync = async eventContext =>
                    {
                        var file = await eventContext.GetFileAsync();
                        var metadata = await file.GetMetadataAsync(eventContext.CancellationToken);
                        var fileId = Meta(metadata, "fileId");
                        if (!FileStore.IsFileId(fileId))
                        {
                            DropTusFiles(store.TusTempDir, eventContext.FileId);
                            return;
                        }

                        var tusFilePath = Path.Combine(store.TusTempDir, eventContext.FileId);
                        var destPath = store.BlobPath(fileId!);
                        long size;
                        if (File.Exists(destPath))
                        {
                            // Idempotent re-upload: keep the existing blob intact.
                            size = new FileInfo(destPath).Length;
                        }
                        else
                        {
                            size = new FileInfo(tusFilePath).Length;
                            try
                            {
                                // Same data directory as files/, so rename is atomic on one filesystem.
                                File.Move(tusFilePath, destPath, overwrite: false);
                            }
                            catch (IOException) when (File.Exists(destPath))
                            {
                                size = new FileInfo(destPath).Length;
                            }
                        }

                        DropTusFiles(store.TusTempDir, eventContext.FileId);

                        var now = clock.GetUtcNow().ToUnixTimeMilliseconds();
                        using var conn = db.Open();
                        FileStore.RecordUpload(conn, fileId!, size, now);
                    },
                },
            });
        });

        api.MapGet("/files/{id}", (HttpContext context, FileStore store, string id) =>
        {
            if (!FileStore.IsFileId(id))
            {
                return Results.BadRequest(new ErrorResponse("invalid file id"));
            }

            var path = store.BlobPath(id);
            if (!File.Exists(path))
            {
                return Results.NotFound(new ErrorResponse("file not found"));
            }

            // Blobs are content-unique by random 128-bit id and opaque ciphertext.
            context.Response.Headers.CacheControl = "private, max-age=31536000, immutable";
            context.Response.Headers.XContentTypeOptions = "nosniff";
            return Results.File(path, "application/octet-stream");
        });
    }

    static void DropTusFiles(string tusDir, string tusId)
    {
        try
        {
            foreach (var path in Directory.GetFiles(tusDir, tusId + "*"))
            {
                try
                {
                    File.Delete(path);
                }
                catch
                {
                }
            }
        }
        catch
        {
        }
    }
}
