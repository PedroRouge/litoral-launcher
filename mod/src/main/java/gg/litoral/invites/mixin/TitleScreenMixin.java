package gg.litoral.invites.mixin;

import gg.litoral.invites.Bridge;
import gg.litoral.invites.InviteScreen;
import gg.litoral.invites.Text;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(TitleScreen.class)
public abstract class TitleScreenMixin extends Screen {
    protected TitleScreenMixin(Component title) {
        super(title);
    }

    @Inject(method = "init", at = @At("RETURN"))
    private void litoral$addFriendsButton(CallbackInfo ci) {
        if (!Bridge.available()) return;
        this.addRenderableWidget(Button.builder(Component.literal(Text.t("Friends", "Amigos")),
                b -> Minecraft.getInstance().setScreen(new InviteScreen(this))).bounds(this.width - 84, this.height - 36, 76, 20).build());
    }
}
