# Local lanes

[`tools/lane.ts`](../../../../tools/lane.ts) runs `pnpm dev` and `pnpm integration` in an isolated lane. It leases a block of loopback ports, exports them as `TERROIR_*_PORT` and creates private scratch space at `TERROIR_TMP` under `.terroir/`. On exit it stops the process group, removes the scratch directory and releases the ports.

- Run one stack per checkout. Use a separate worktree or copy for each concurrent stack.
- Read ports from the environment. Never kill the process that holds a port. Start a new lane.
- Run one interactive `terraform login` at a time, because its callback ports come from discovery.
- Give each fixture its own subdirectory for `HOME`, `TF_DATA_DIR` and plugin caches. Save evidence elsewhere before exit.
- A command that starts its own session must clean it up.

The launcher removes common cloud and Terraform variables. It is **not a security sandbox**. Credential files, login profiles and the network stay reachable, and local providers run directly on the host. Use trusted fixtures and synthetic state.
