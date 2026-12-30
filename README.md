# ThingWeave Studio for Orca

Version `0.13.1` runs in Orca 1.4.291 and later. In the sidebar, choose **Quick Estimate** and paste a parts list or click an example to check compatibility and regional prices. This sends the list to ThingWeave’s public Model Context Protocol (MCP) endpoint. The latest unsigned estimate stays on this device. Sign in with edit access to save it as a cloud project.

Studio uses Chinese if your browser or Orca lists Chinese as a language, or if a project title contains Chinese characters. Otherwise, Studio uses English. Select **中文** (**ZH** in English) or **EN** in the top bar to override this choice. Studio remembers your selection on this device even after you sign out.

On a wide screen, open a project to review its parts, connections and checks. **Try sample** opens a separate example. **Save to cloud** saves your workbench edits when the service supports it. **This session only** means those edits stay in the panel until you close it or sign out. Confirming an uploaded CSV saves the parts list separately. You can still review local estimates offline.

In **All Projects**, click a row or focus its title and press Enter to edit requirements. Studio saves them after a short pause. Choose **Edit BOM**, then **Save & recalculate** to record a new estimate.

Click the folder with a plus sign to link a local Orca workspace. Click the linked folder to open it. To switch workspaces or unlink one, right-click the folder or use the menu beside it in project details. **Has Workspace** lists linked projects. Project links stay on this machine.

Use the project menu to rename, archive or move a project to Trash. Undo restores the link if the workspace is still available. Permanent deletion and emptying Trash require confirmation. Projects stay recoverable for 30 days unless permanently deleted.

## Permissions

Studio can create a Git workspace, launch an agent and send a task brief to a terminal you select. Choose an agent terminal, since sending the brief also presses Enter. You can copy the brief instead. New agents in a linked workspace receive the project ID and title. Studio writes these and the latest estimate number to `.thingweave/project.json` on local workspaces. Unlinking removes a matching file. **Sync BOM to repo** replaces `hardware/bom.csv`. For remote workspaces Studio offers a download. Review both files before committing them to a shared repository.

Studio runs a trusted Node.js worker under your local account. It uses plugin storage for project summaries, draft estimates, retries and workspace links. It reads workspace names and branches and opens a workspace when you click its folder. The browser returns to a temporary listener on 127.0.0.1. OAuth tokens use the system keyring. If secure storage is unavailable, tokens stay in memory until the worker stops. Sign out from the account menu to remove credentials and cached project summaries. Local links and pending edits are retained.

Studio requests `read`, `project:write` and `offline_access`. Your agent has its own authorization.

## Connect an agent

1. Install and enable the plugin in Orca 1.4.291 or later.
2. In **Settings → MCP servers → From plugins**, enable **thingweave-public** for public guides and MCP Skills. Enable **thingweave** for the agent and workspace that need access to private projects.
3. Follow Orca’s sign-in prompt. Sign in with Google (`openid email profile` only) and review the per-scope OAuth 2.1 permissions on the ThingWeave consent screen before approving:
   - `read` *(required)* — read connected projects, requirements, research, build plans, compute tasks (`compute_tasks_list`, `compute_task_get`), and approved attachments.
   - `project:write` *(optional)* — create/bind projects (`project_create`, `project_bind`), submit requirements, checkpoints, research, build plans, decisions, and cases.
   - `attachment:write` *(optional)* — prepare and upload UTF-8 `.txt` attachments (`<= 5 MiB`, each requiring per-file SHA-256 web approval).
   - `export` *(optional)* — export owner-only UTF-8 project packages (`asset_export`).
   - `compute:write` *(optional)* — submit and update Topology 1 external compute/simulation/calibration tasks (`compute_task_submit`, `compute_task_update`) and structured experiment results (`experiment_result_submit`). ThingWeave never collects, stores, or proxies Google Colab OAuth tokens.
   - `offline_access` *(when requested)* — 5-minute access tokens, 30-day idle sliding refresh expiry, 90-day absolute maximum lifetime.
4. Ask your agent to list the ThingWeave projects you have connected. A new account can show an empty list. After connecting a project, try “Summarize the requirements and open questions for this project.”

## Endpoints & boundaries

- **Authenticated MCP**: `thingweave` connects to `https://thingweave.com/mcp` with OAuth for your scoped project tools (including all five Topology 1 compute tools: `compute_tasks_list`, `compute_task_get`, `compute_task_submit`, `compute_task_update`, `experiment_result_submit`) and nine public tools covering guides, XIAO boards, DFRobot compatibility, and IoT telemetry stacks.
- Your agent sends the inputs for the ThingWeave tools you invoke to that service.
- **Public read-only MCP (no sign-in)**: `thingweave-public` connects to `https://thingweave.com/mcp/public` with `search_guides`, `get_guide`, `certification_path`, `hardware_stage_checklist`, `search_dev_boards`, `get_dev_board_spec`, `search_compatible_sensors`, and `recommend_iot_cloud_stack`. Orca discovers `thingweave-hardware-planning` here through `io.modelcontextprotocol/skills`.
- **Explicit exclusions**: Formal quoting, parts procurement, manufacturing, payment, and engineering sign-off are explicitly out of scope (`payment.can_charge` is `false`).
- Keep access limited to the agents and workspaces where you need it. To disconnect, disable the plugin in Orca or [revoke the agent authorization in ThingWeave](https://thingweave.com/oauth/grants).

## Resources

[ThingWeave workspace](https://thingweave.com) · [Documentation (English)](https://thingweave.com/docs) · [Privacy](https://thingweave.com/privacy) · [Terms](https://thingweave.com/terms) · [Support](mailto:privacy@thingweave.com)

[Agent setup](https://thingweave.com/agent-setup) · [Agent setup guide (Markdown)](https://thingweave.com/agent-setup.md) · [Site and guide index](https://thingweave.com/llms.txt) · [ThingWeave skill](https://thingweave.com/SKILL.md)

The plugin is free to use and distributed under the [MIT License](LICENSE).
