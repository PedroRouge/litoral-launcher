package gg.litoral.invites;

import net.minecraft.client.Minecraft;

/** Spanish for Spanish-language players, English for everyone else. */
public final class Text {
    private Text() {}

    public static String t(String en, String es) {
        Minecraft mc = Minecraft.getInstance();
        String lang = mc != null && mc.options != null ? mc.options.languageCode : "en_us";
        return lang != null && lang.startsWith("es") ? es : en;
    }
}
