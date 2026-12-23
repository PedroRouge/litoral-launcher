package gg.litoral.invites;

import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.InputConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import org.lwjgl.glfw.GLFW;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.ConcurrentLinkedQueue;

/** Loader-independent heart of the mod: polling the launcher, announcing invites and joining them. */
public final class Core {
    private static final ConcurrentLinkedQueue<State.Invite> toasts = new ConcurrentLinkedQueue<>();
    private static boolean joinKeyWasDown = false;
    private static boolean started = false;

    private Core() {}

    /** Called once per game start by each loader's entry point. */
    public static synchronized void start() {
        if (started || !Bridge.available()) return; // not started by Litoral Launcher
        started = true;
        Thread t = new Thread(Core::pollLoop, "litoral-invites-poller");
        t.setDaemon(true);
        t.start();
    }

    private static void pollLoop() {
        while (true) {
            try {
                toasts.addAll(State.update(Bridge.get("/v1/state").join()));
                Thread.sleep(4000);
            } catch (InterruptedException e) {
                return;
            } catch (RuntimeException ignored) {
                try { Thread.sleep(8000); } catch (InterruptedException e) { return; }
            }
        }
    }

    /** Called every client tick by each loader. */
    public static void tick(Minecraft mc) {
        if (!started) return;
        State.Invite next;
        while ((next = toasts.poll()) != null) {
            String where = next.world().isBlank() ? "" : " · " + next.world();
            Compat.toast(mc,
                    Component.literal(Text.t(next.from() + " invited you", next.from() + " te invitó")),
                    Component.literal(Text.t("Press J to join" + where, "Tocá J para unirte" + where)));
        }
        // J joins the latest invite from the title screen or the pause menu (never while typing).
        boolean calm = mc.screen == null || mc.screen instanceof PauseScreen || mc.screen instanceof TitleScreen;
        boolean down = mc.getWindow() != null && InputConstants.isKeyDown(mc.getWindow().getWindow(), GLFW.GLFW_KEY_J);
        if (down && !joinKeyWasDown && calm && !(mc.screen instanceof ChatScreen)) {
            List<State.Invite> inv = State.invites();
            if (!inv.isEmpty()) join(inv.get(0));
        }
        joinKeyWasDown = down;
    }

    public static void join(State.Invite invite) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.level != null) {
            mc.level.disconnect();
            mc.disconnect();
        }
        Compat.connect(mc, "Litoral · " + invite.from(), invite.address());
        JsonObject body = new JsonObject();
        body.addProperty("id", invite.id());
        Bridge.post("/v1/invites/dismiss", body, Duration.ofSeconds(5)); // the invite is used up
    }
}
