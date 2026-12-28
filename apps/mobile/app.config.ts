import type { ConfigContext, ExpoConfig } from "expo/config";

/**
 * A release build asks its Expo project for app updates and registers push tokens with
 * it, so the project must be the publisher's own. The repository names none: link one
 * with `eas init` and set `updates.url` before building a release.
 */
function requireOwnExpoProject(config: ConfigContext["config"]): void {
  const projectId = (config.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
  if (!projectId || !config.updates?.url) {
    throw new Error(
      "This app is not linked to an Expo project. Run `eas init` with your own Expo account and set `updates.url` in app.json before building a release.",
    );
  }
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const profile = process.env.EAS_BUILD_PROFILE;
  if (profile === "production" || profile === "preview") requireOwnExpoProject(config);
  if (profile === "production") {
    const apiUrl = process.env.EXPO_PUBLIC_API_URL;
    if (!apiUrl) {
      throw new Error(
        "EXPO_PUBLIC_API_URL must be set in the EAS production environment before building for the App Store.",
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(apiUrl);
    } catch {
      throw new Error("EXPO_PUBLIC_API_URL must be a valid URL.");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("EXPO_PUBLIC_API_URL must use HTTPS for production builds.");
    }
  }

  return config as ExpoConfig;
};
