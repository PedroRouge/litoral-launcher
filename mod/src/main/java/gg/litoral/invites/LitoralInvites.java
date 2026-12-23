package gg.litoral.invites;

import com.mojang.blaze3d.platform.InputConstants;
import net.fabricmc.api.ClientModInitializer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.toasts.SystemToast;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.network.chat.Component;
import org.lwjgl.glfw.GLFW;

import java.util.List;
import java.util.concurrent.ConcurrentLinkedQueue;

public final class LitoralInvites implements ClientModInitializer {
    private static final ConcurrentLinkedQueue<State.Invite> toasts = new ConcurrentLinkedQueue<>();
    private static boolean joinKeyWasDown = false;

    @Override
    public void onInitializeClient() {
        if (!Bridge.available()) return; // not started by Litoral Launcher
        Thread t = new Thread(LitoralInvites::pollLoop, "litoral-invites-poller");
        t.setDaemon(true);
        t.start();
    }

    private static void pollLoop() {
        while (true) {
            try {
                List<State.Invite> fresh = State.update(Bridge.get("/v1/state").join());
                toasts.addAll(fresh);
                Thread.sleep(4000);
            } catch (InterruptedException e) {
                return;
            } catch (RuntimeException ignored) {
                try { Thread.sleep(8000); } catch (InterruptedException e) { return; }
            }
        }
    }

    /** Called every client tick (see MinecraftMixin). */
    public static void tick(Minecraft mc) {
        State.Invite next;
        while ((next = toasts.poll()) != null) {
            String where = next.world().isBlank() ? "" : " · " + next.world();
            SystemToast.add(mc.getToasts(), SystemToast.SystemToastId.PERIODIC_NOTIFICATION,
                    Component.literal(Text.t(next.from() + " invited you", next.from() + " te invitó")),
                    Component.literal(Text.t("Press J to join" + where, "Tocá J para unirte" + where)));
        }
        // J joins the latest invite from the game, the title screen or the pause menu (not while typing).
        boolean typingScreen = mc.screen != null && !(mc.screen instanceof PauseScreen) && !(mc.screen instanceof TitleScreen);
        boolean down = mc.getWindow() != null && InputConstants.isKeyDown(mc.getWindow().getWindow(), GLFW.GLFW_KEY_J);
        if (down && !joinKeyWasDown && !typingScreen && !(mc.screen instanceof ChatScreen)) {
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
        ServerData data = new ServerData("Litoral · " + invite.from(), invite.address(), ServerData.Type.OTHER);
        ConnectScreen.startConnecting(new TitleScreen(), mc, ServerAddress.parseString(invite.address()), data, false, null);
        // the invite is used up
        com.google.gson.JsonObject body = new com.google.gson.JsonObject();
        body.addProperty("id", invite.id());
        Bridge.post("/v1/invites/dismiss", body, java.time.Duration.ofSeconds(5));
    }
}
