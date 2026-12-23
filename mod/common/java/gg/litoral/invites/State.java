package gg.litoral.invites;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Latest friends and invites the launcher reported. Written by the poller thread, read by the screens. */
public final class State {
    public record Friend(String username, boolean online, String status, String activity) {}

    public record Invite(long id, String from, String address, String world) {}

    private static volatile List<Friend> friends = List.of();
    private static volatile List<Invite> invites = List.of();
    private static volatile boolean signedIn = false;
    private static final Set<Long> announced = new HashSet<>();

    private State() {}

    public static List<Friend> friends() { return friends; }
    public static List<Invite> invites() { return invites; }
    public static boolean signedIn() { return signedIn; }

    /** Applies a launcher answer and returns invites that were not announced yet. */
    public static synchronized List<Invite> update(JsonObject o) {
        if (o == null || o.has("error")) return List.of();
        signedIn = o.has("signedIn") && o.get("signedIn").getAsBoolean();
        List<Friend> f = new ArrayList<>();
        for (JsonElement e : arr(o, "friends")) {
            JsonObject j = e.getAsJsonObject();
            f.add(new Friend(str(j, "username"), j.has("online") && j.get("online").getAsBoolean(), str(j, "status"), str(j, "activity")));
        }
        f.sort((a, b) -> a.online() == b.online() ? a.username().compareToIgnoreCase(b.username()) : a.online() ? -1 : 1);
        List<Invite> inv = new ArrayList<>();
        List<Invite> fresh = new ArrayList<>();
        for (JsonElement e : arr(o, "invites")) {
            JsonObject j = e.getAsJsonObject();
            Invite i = new Invite(j.get("id").getAsLong(), str(j, "from"), str(j, "address"), str(j, "world"));
            inv.add(i);
            if (announced.add(i.id())) fresh.add(i);
        }
        friends = f;
        invites = inv;
        return fresh;
    }

    private static JsonArray arr(JsonObject o, String k) {
        return o.has(k) && o.get(k).isJsonArray() ? o.getAsJsonArray(k) : new JsonArray();
    }

    private static String str(JsonObject o, String k) {
        return o.has(k) && !o.get(k).isJsonNull() ? o.get(k).getAsString() : "";
    }
}
