# Link another browser to one existing private conversation

## Decision

Revised 2027-01-01. The workbench now covers everyday use in Now, Conversations, Life chronicle and Gallery. The separate Life screen duplicated those views and has been retired. The desktop opens Now when configured to do so. Pinning and private alerts belong to the main workbench window. Only its authenticated loopback document can invoke these native commands.

The operator pairs a browser from the primary Local Chat instance. A separate browser and the tray's Mini Chat window use a single private thread at `/chat`. The paired browser receives a limited session. Mini Chat reuses the operator's local browser store but has no native command grants. Both represent the same participant in one conversation.

[ADR-0003](0003-separate-runtime-control-from-social-requests.md) separates ordinary requests from administrative authority. [ADR-0020](0020-a-management-page-apart-from-the-daemon.md) and [ADR-0036](0036-desktop-distribution-and-managed-runtime.md) keep the operator login and the desktop bridge local. A regular browser must never need that login to use a linked conversation.

The operator creates a short-lived, single-use code. A separate browser redeems it by a same-origin form POST for an opaque, HTTP-only cookie. The server keeps only transient grants, indexed by token digest. The grant expires within 24 hours and can be revoked earlier. The profile, primary Local Chat instance configuration, private room, sender and identity determine the scope. Replacing the profile or restarting the WebUI clears grants. Codes and cookies stay out of URLs, snapshots and persistent application storage.

A limited session has an explicit allowlist of page assets and private chat operations. The server selects the sender and conversation, validates the App binding again at dispatch and confines upload claims to one session and revision. Media links are opaque and resolved against visible, retained sources. The server checks again after asynchronous retrieval. The administrative feed and unrestricted gallery, settings, tools, traces and control endpoints require a separate operator credential.

## Consequences

- Pair only a device you control. A paired browser can read the conversation and send as its existing participant. This is unsuitable as an invitation to another person or as a multi-tenant identity system.
- Only confirmed social sends and explicitly linked, visible sources contribute to a story. Bounded lookups may omit older or unverifiable entries. Shared works can outlive the recent chat window. Rebuilding from retained records keeps each story subject to the current visibility checks.
- The server exposes coarse presence signals. Unshared work, private activity text and tool inputs remain private.
- The default local binding, the requirement for a trusted tunnel from another machine, and the separate operator workbench remain in place. Connections do not establish a cloud relay or a background mobile push service.
