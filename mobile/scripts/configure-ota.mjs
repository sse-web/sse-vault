#!/usr/bin/env node
/**
 * Turns OTA on for a CI build/publish by writing the Expo project id (and optional
 * Ed25519 manifest public key) into mobile/app.json IN THE CI WORKSPACE (nothing is committed).
 *
 *   EAS_PROJECT_ID=<uuid> [OTA_CHANNEL=production] [MANIFEST_SIGNING_PUBLIC_KEY=<base64>] \
 *     node mobile/scripts/configure-ota.mjs [--require]
 *
 * Without EAS_PROJECT_ID the app is built with OTA disabled (native APK differential
 * updates still work). With --require the script fails instead.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const file = join(dirname(fileURLToPath(import.meta.url)), "..", "app.json");
const config = JSON.parse(readFileSync(file, "utf8"));
const id = (process.env.EAS_PROJECT_ID || "").trim();
const channel = (process.env.OTA_CHANNEL || "production").trim();
const manifestPubKey = (process.env.MANIFEST_SIGNING_PUBLIC_KEY || "").trim();

if (!id) {
  if (process.argv.includes("--require")) {
    console.error("EAS_PROJECT_ID is not set. Add it as a GitHub Actions variable or secret (see mobile/UPDATE_SYSTEM.md).");
    process.exit(1);
  }
  config.expo.updates = { ...(config.expo.updates || {}), enabled: false };
  console.log("OTA: EAS_PROJECT_ID not set, building with OTA disabled.");
} else {
  if (!/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
    console.error(`EAS_PROJECT_ID "${id}" does not look like a UUID.`);
    process.exit(1);
  }
  config.expo.updates = {
    ...(config.expo.updates || {}),
    enabled: true,
    url: `https://u.expo.dev/${id}`,
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
    requestHeaders: { "expo-channel-name": channel },
  };
  config.expo.extra = { ...(config.expo.extra || {}), eas: { projectId: id } };
  console.log(`OTA: enabled (channel "${channel}", runtimeVersion ${config.expo.runtimeVersion}).`);
}

if (manifestPubKey) {
  config.expo.extra = { ...(config.expo.extra || {}), manifestPublicKey: manifestPubKey };
  console.log("Manifest verification: embedded Ed25519 public key into expo.extra.manifestPublicKey.");
}

writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
