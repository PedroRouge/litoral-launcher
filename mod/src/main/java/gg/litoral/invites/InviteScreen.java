package gg.litoral.invites;

import com.google.gson.JsonObject;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.util.HttpUtil;

import java.time.Duration;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Pick friends to invite to the open world, and see the invites you received. */
public class InviteScreen extends Screen {
    private enum Share { NONE, OPENING, READY, FAILED }

    private static final int ROWS = 5;
    private final Screen parent;
    private Share share = Share.NONE;
    private String shareMessage = "";
    private String address = "";
    private String world = "";
    private final Set<String> sent = new HashSet<>();
    private int page = 0;
    private int shownFriends = -1;
    private int shownInvites = -1;

    public InviteScreen(Screen parent) {
        super(Component.literal(Text.t("Invite friends", "Invitar amigos")));
        this.parent = parent;
    }

    @Override
    protected void init() {
        Minecraft mc = Minecraft.getInstance();
        if (share == Share.NONE && mc.getSingleplayerServer() != null) startShare(mc);
        buildWidgets();
    }

    private void buildWidgets() {
        int cx = this.width / 2;
        int y = 54;
        List<State.Friend> friends = State.friends();
        int pages = Math.max(1, (friends.size() + ROWS - 1) / ROWS);
        page = Math.min(page, pages - 1);
        shownFriends = friends.size();
        shownInvites = State.invites().size();
        for (int i = page * ROWS; i < Math.min(friends.size(), (page + 1) * ROWS); i++) {
            State.Friend f = friends.get(i);
            boolean already = sent.contains(f.username());
            Button b = Button.builder(Component.literal(already ? Text.t("Sent", "Enviada") : Text.t("Invite", "Invitar")), btn -> invite(f, btn))
                    .bounds(cx + 56, y, 64, 20).build();
            b.active = share == Share.READY && f.online() && !already;
            addRenderableWidget(b);
            y += 24;
        }
        if (pages > 1) {
            addRenderableWidget(Button.builder(Component.literal("<"), b -> { page = Math.max(0, page - 1); rebuildWidgets(); }).bounds(cx - 120, 54 + ROWS * 24, 20, 20).build());
            addRenderableWidget(Button.builder(Component.literal(">"), b -> { page = Math.min(pages - 1, page + 1); rebuildWidgets(); }).bounds(cx + 100, 54 + ROWS * 24, 20, 20).build());
        }
        int iy = 54 + ROWS * 24 + 40;
        List<State.Invite> invites = State.invites();
        for (int i = 0; i < Math.min(2, invites.size()); i++) {
            State.Invite inv = invites.get(i);
            addRenderableWidget(Button.builder(Component.literal(Text.t("Join", "Unirse")), b -> LitoralInvites.join(inv)).bounds(cx + 56, iy, 64, 20).build());
            iy += 24;
        }
        addRenderableWidget(Button.builder(Component.literal(Text.t("Close", "Cerrar")), b -> onClose()).bounds(cx - 50, this.height - 28, 100, 20).build());
    }

    private void startShare(Minecraft mc) {
        IntegratedServer server = mc.getSingleplayerServer();
        if (server == null) return;
        world = server.getWorldData().getLevelName();
        share = Share.OPENING;
        shareMessage = Text.t("Opening your world…", "Abriendo tu mundo…");
        if (!server.isPublished()) {
            int port = HttpUtil.getAvailablePort();
            if (!server.publishServer(server.getDefaultGameType(), false, port)) {
                share = Share.FAILED;
                shareMessage = Text.t("Could not open the world to the network.", "No se pudo abrir el mundo a la red.");
                return;
            }
        }
        JsonObject body = new JsonObject();
        body.addProperty("port", server.getPort());
        body.addProperty("world", world);
        body.addProperty("version", SharedConstants.getCurrentVersion().getName());
        Bridge.post("/v1/share", body, Duration.ofSeconds(120)).thenAccept(o -> mc.execute(() -> {
            if (o.has("address")) {
                share = Share.READY;
                address = o.get("address").getAsString();
                shareMessage = Text.t("Ready. Friends join at ", "Listo. Tus amigos entran a ") + address;
            } else if (o.has("needsLink")) {
                share = Share.FAILED;
                shareMessage = Text.t("Approve the tunnel in the browser that just opened, then come back.", "Aprobá el túnel en el navegador que se abrió y volvé acá.");
            } else {
                share = Share.FAILED;
                shareMessage = o.has("message") ? o.get("message").getAsString() : Text.t("The tunnel could not be opened.", "No se pudo abrir el túnel.");
            }
            rebuildWidgets();
        }));
    }

    private void invite(State.Friend f, Button button) {
        button.active = false;
        JsonObject body = new JsonObject();
        body.addProperty("username", f.username());
        body.addProperty("address", address);
        body.addProperty("world", world);
        body.addProperty("version", SharedConstants.getCurrentVersion().getName());
        Bridge.post("/v1/invite", body, Duration.ofSeconds(10)).thenAccept(o -> Minecraft.getInstance().execute(() -> {
            if (!o.has("error")) sent.add(f.username());
            else shareMessage = o.has("message") ? o.get("message").getAsString() : Text.t("The invite was not sent.", "No se pudo enviar la invitación.");
            rebuildWidgets();
        }));
    }

    @Override
    public void tick() {
        if (State.friends().size() != shownFriends || State.invites().size() != shownInvites) rebuildWidgets();
    }

    @Override
    public void render(GuiGraphics g, int mouseX, int mouseY, float partial) {
        super.render(g, mouseX, mouseY, partial);
        int cx = this.width / 2;
        g.drawCenteredString(this.font, this.title, cx, 14, 0xFFFFFF);
        if (!shareMessage.isEmpty()) g.drawCenteredString(this.font, shareMessage, cx, 32, share == Share.FAILED ? 0xFF8080 : share == Share.READY ? 0x80FF80 : 0xCCCCCC);
        else if (Minecraft.getInstance().getSingleplayerServer() == null) g.drawCenteredString(this.font, Text.t("Open a world to invite friends.", "Abrí un mundo para invitar amigos."), cx, 32, 0xCCCCCC);

        List<State.Friend> friends = State.friends();
        int y = 54;
        if (friends.isEmpty()) g.drawCenteredString(this.font, State.signedIn() ? Text.t("No friends yet. Add them in the launcher.", "Todavía no tenés amigos. Agregalos en el launcher.") : Text.t("Sign in with your Litoral account in the launcher.", "Entrá con tu cuenta Litoral en el launcher."), cx, y + 8, 0xAAAAAA);
        for (int i = page * ROWS; i < Math.min(friends.size(), (page + 1) * ROWS); i++) {
            State.Friend f = friends.get(i);
            int dot = f.online() ? ("away".equals(f.status()) ? 0xFFE0A030 : 0xFF50E050) : 0xFF707070;
            g.fill(cx - 120, y + 6, cx - 114, y + 12, dot);
            String label = f.username() + (f.online() && !f.activity().isBlank() ? "  §7" + f.activity() : "");
            g.drawString(this.font, label, cx - 108, y + 6, f.online() ? 0xFFFFFF : 0x999999, false);
            y += 24;
        }
        List<State.Invite> invites = State.invites();
        int iy = 54 + ROWS * 24 + 40;
        if (!invites.isEmpty()) g.drawCenteredString(this.font, Text.t("Invitations", "Invitaciones"), cx, iy - 14, 0xFFD070);
        for (int i = 0; i < Math.min(2, invites.size()); i++) {
            State.Invite inv = invites.get(i);
            String w = inv.world().isBlank() ? "" : " · " + inv.world();
            g.drawString(this.font, inv.from() + w, cx - 120, iy + 6, 0xFFFFFF, false);
            iy += 24;
        }
    }

    @Override
    public void onClose() {
        Minecraft.getInstance().setScreen(parent);
    }
}
