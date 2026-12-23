package gg.litoral.invites;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;

import java.util.function.Consumer;

/** What each loader calls when a screen opens; the buttons are the same everywhere. */
public final class Hooks {
    private Hooks() {}

    /** "Invitar amigos", bottom right of the pause menu, only inside a world you host. */
    public static void pause(Screen screen, Consumer<AbstractWidget> add) {
        Minecraft mc = Minecraft.getInstance();
        if (!Bridge.available() || mc.getSingleplayerServer() == null) return;
        add.accept(Button.builder(Component.literal(Text.t("Invite friends", "Invitar amigos")),
                b -> mc.setScreen(new InviteScreen(screen))).bounds(screen.width - 112, screen.height - 28, 104, 20).build());
    }

    /** "Amigos" on the title screen, to see and accept invitations before opening a world. */
    public static void title(Screen screen, Consumer<AbstractWidget> add) {
        if (!Bridge.available()) return;
        add.accept(Button.builder(Component.literal(Text.t("Friends", "Amigos")),
                b -> Minecraft.getInstance().setScreen(new InviteScreen(screen))).bounds(screen.width - 84, screen.height - 36, 76, 20).build());
    }
}
