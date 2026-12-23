package gg.litoral.invites;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.toasts.SystemToast;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;
import net.minecraft.network.chat.Component;

/** The few calls whose shape changed between Minecraft versions (this one: 1.21 - 1.21.1). */
public final class Compat {
    private Compat() {}

    public static void toast(Minecraft mc, Component title, Component body) {
        SystemToast.add(mc.getToasts(), SystemToast.SystemToastId.PERIODIC_NOTIFICATION, title, body);
    }

    public static void leaveWorld(Minecraft mc) {
        if (mc.level != null) {
            mc.level.disconnect();
            mc.disconnect();
        }
    }

    public static void connect(Minecraft mc, String label, String address) {
        ServerData data = new ServerData(label, address, ServerData.Type.OTHER);
        ConnectScreen.startConnecting(new TitleScreen(), mc, ServerAddress.parseString(address), data, false, null);
    }
}
