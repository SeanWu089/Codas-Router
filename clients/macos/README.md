# Codas Mac DCE Preview

The Apple Silicon preview bundles a native Flutter client, Node, DevSpace, the native SQLite dependency, and the DCE member runtime. The build must start the packaged backend, deny anonymous MCP access, and read a real fixture using the loopback OAuth adapter before publishing an Actions artifact.

Download the build artifact and check its SHA-256. Unzip the inner archive and run `Install-Codas-DCE-Preview.command --plan` to verify the package. Use `--apply` for a first install under `~/Applications`. Open Codas DCE Preview, choose Connection settings, and supply the existing owner-approved DCE state directory and configured local HTTP proxy. The state stays in its existing directory and the package carries no device credentials. Approve any new device through the existing owner process before configuring this client.

Turning on access explicitly registers the preview LaunchAgent and starts its private DevSpace state on loopback. Turning off access unloads and disables that same job. Preserve the ordinary Codas services during verification. An existing listener on a required port blocks activation. This preview requires a separate physical WPC continuity check before replacement of a previously installed service.
