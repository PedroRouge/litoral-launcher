package gg.litoral.invites;

import net.fabricmc.api.ClientModInitializer;

public final class LitoralInvites implements ClientModInitializer {
    @Override
    public void onInitializeClient() {
        Core.start();
    }
}
