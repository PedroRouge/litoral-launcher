package gg.litoral.invites;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;

/** Talks to the Litoral Launcher that started this game, over a port on this computer only. */
public final class Bridge {
    private static final String API = System.getProperty("litoral.api");
    private static final String TOKEN = System.getProperty("litoral.token");
    private static final HttpClient HTTP = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    private Bridge() {}

    /** False when the game was not started by Litoral Launcher (then the mod does nothing). */
    public static boolean available() {
        return API != null && !API.isBlank() && TOKEN != null && !TOKEN.isBlank();
    }

    public static CompletableFuture<JsonObject> get(String path) {
        return send(HttpRequest.newBuilder(URI.create(API + path)).GET(), Duration.ofSeconds(6));
    }

    /** Sharing can take a while: the launcher may have to start the tunnel program and wait for an address. */
    public static CompletableFuture<JsonObject> post(String path, JsonObject body, Duration timeout) {
        return send(HttpRequest.newBuilder(URI.create(API + path)).header("content-type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString())), timeout);
    }

    private static CompletableFuture<JsonObject> send(HttpRequest.Builder b, Duration timeout) {
        HttpRequest req = b.header("x-litoral-token", TOKEN).timeout(timeout).build();
        return HTTP.sendAsync(req, HttpResponse.BodyHandlers.ofString()).thenApply(r -> {
            try {
                var el = JsonParser.parseString(r.body());
                if (el.isJsonObject()) return el.getAsJsonObject();
            } catch (RuntimeException ignored) {
            }
            JsonObject err = new JsonObject();
            err.addProperty("error", "bad_answer");
            return err;
        }).exceptionally(e -> {
            JsonObject err = new JsonObject();
            err.addProperty("error", "launcher_unreachable");
            return err;
        });
    }
}
