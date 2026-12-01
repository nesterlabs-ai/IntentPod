# Reporting security issues

Use the repository host’s private vulnerability reporting facility when enabled, or contact a maintainer privately through the host. Do not include live credentials, customer material or exploit details in a public issue.

Protected boundaries include project membership, immutable scope approvals, execution workspace access, signed channel identity and source provenance. Documents, transcripts and model output are untrusted data and cannot grant execution authority.

The coordinator and Hermes bridge require separate installation credentials and should be reachable only on trusted networks. Project workspaces and model/integration credentials belong to the installation. Run each customer organization in a separate installation and preserve project access checks within it.
