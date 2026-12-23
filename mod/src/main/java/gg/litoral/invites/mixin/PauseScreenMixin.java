package gg.litoral.invites.mixin;

import gg.litoral.invites.Bridge;
import gg.litoral.invites.InviteScreen;
import gg.litoral.invites.Text;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(PauseScreen.class)
public abstract class PauseScreenMixin extends Screen {
    protected PauseScreenMixin(Component title) {
        super(title);
    }

    @Inject(method = "init", at = @At("RETURN"))
    private void litoral$addInviteButton(CallbackInfo ci) {
        Minecraft mc = Minecraft.getInstance();
        if (!Bridge.available() || mc.getSingleplayerServer() == null) return;
        this.addRenderableWidget(Button.builder(Component.literal(Text.t("Invite friends", "Invitar amigos")),
                b -> mc.setScreen(new InviteScreen(this))).bounds(this.width - 112, this.height - 28, 104, 20).build());
    }
}
