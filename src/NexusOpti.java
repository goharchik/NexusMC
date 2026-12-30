import java.io.File;
public final class NexusOpti {
    public static void main(String[] args) throws Exception {
        Class<?> installer = Class.forName("optifine.Installer");
        installer.getMethod("doInstall", File.class).invoke(null, new File(args[0]));
    }
}
