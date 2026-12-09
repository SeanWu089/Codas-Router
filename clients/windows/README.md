# Codas for Windows — RC8 candidate

Enter the trusted HTTPS Core origin, its pairing code and an authorized workspace. The access switch starts off. Existing paired RC7 profiles retain their original origin and credentials. A separate explicit re-enrollment workflow is required to move to another Core.

This public-safe source snapshot preserves the SSE-only transport, redirect rejection, local session authorization, bundled DevSpace Lite and RC7 UI. Private build archives and history are not included. The Windows workflow performs runtime and disposable Windows installation tests before publishing a prerelease. Real-device acceptance remains separate.


## Experimental Network Onboarding Preview
The local integration branch includes a deliberately limited Create / Join
preview. Compile with CODAS_NETWORK_ONBOARDING=true via the opt-in
windows/packaging/build-agent.ps1 -NetworkOnboardingPreview build path.
It uses a separate installer identity and output; it does not migrate or
overwrite existing RC8 configuration. The new network state uses network-v2,
separate from the legacy state-v3. Native Windows private-directory ACL
validation must succeed before state creation or use. The helper does not
change existing ACLs or execution policy. Create establishes a network
identity; starting Core is a separate explicit action. The Core listens
on loopback and provides membership management only, no DevSpace proxy
or remote execution. Join requires a trusted HTTPS origin, network ID and
single-use invitation. Public ingress provisioning, execution activation,
native build/installer and physical acceptance remain open. The Node
controller and Flutter widgets have automated fixture coverage; they are
not a verified Windows installer.


Network Preview ingress configuration now accepts an owner-controlled HTTPS
DNS origin. An existing Tunnel must be independently configured to forward
to the displayed loopback Core port. The preview performs a credential-free,
short-lived round-trip challenge and permits generation of a remote
invitation bundle using the verified origin. Validation expires after five
minutes and does not survive Core restart. Clearing verification does not
revoke previously issued invitations; use Cancel unused invitations for that.
No domain, tunnel, external firewall rule, or cloud account is automatically
created or changed. Another device on a separate network must still test
actual reachability and persistent transport before deployment acceptance.


Network Preview now supports explicit sustained membership presence and a
separately approved foreground directory-name preview. A member grants one
dedicated root for up to ten minutes; the local Core requests only immediate
entry names, never arbitrary paths or file contents. Disconnect or revocation
clears the grant. This is not an execution sandbox. Native ACL validation
uses icacls for new empty directories and standard read-only Windows
descriptor/attribute queries, without running .ps1 helpers or changing
execution policy. Existing directory ACLs are verified, never repaired
automatically. Native Windows isolated protocol and ACL integration tests
are required during preview packaging. This remains a source/runtime
checkpoint, not a built or accepted Windows installer.
