// electron-builder afterPack hook: flips Electron "fuses" in the packaged binary so that common ways of abusing
// Electron are switched off in the shipped app. Runs BEFORE code signing (changing the binary afterwards would
// invalidate the signature).
const path = require("node:path");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

module.exports = async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const name = packager.appInfo.productFilename;
  const exe =
    electronPlatformName === "darwin" ? path.join(appOutDir, `${name}.app`, "Contents", "MacOS", name)
    : electronPlatformName === "win32" ? path.join(appOutDir, `${name}.exe`)
    : path.join(appOutDir, packager.executableName);
  await flipFuses(exe, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: electronPlatformName === "darwin" && context.arch === 3 /* arm64 */,
    [FuseV1Options.RunAsNode]: false, // ELECTRON_RUN_AS_NODE can't turn the app into a Node shell
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false, // no --inspect
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true, // refuse a tampered app.asar
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });
};
