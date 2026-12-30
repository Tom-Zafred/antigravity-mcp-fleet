# Session Guard (`session-guard` v2.10.1) - ANIR-SG2 Protocol
[MCP:SESSION_GUARD_V2|TOOLS:7(5_MODEL+2_APP)|EAGER:session_get_health,session_export_state]
- `session_get_health`: Default (`format:"anir"`) emits `[SG2|ST:OK|WARN|CRIT|M:N4H|N4X|C4H|C4M|HE4X|HE4H|RET|UNK|T:c/m|KB:c/m|TOK:c/m|PCT:n|V:nK|ETR:n|CMP:LOW|MOD|ELEV|IMM|UP:OK|MIGRATE|EST:$x.xx(|V_OUT:<n>K)(|KV:TTL_PAUSE|KV:COLLAPSE)(|STALE_MCP)|ACT:OK|SWITCH_MODEL|MIGRATE_CACHE_RESET|MIGRATE|MIGRATE_NOW|REANCHOR]` via `scanLineTokens()`, Rolling-Median ETR, mixed-model cost, dual-surface App+IDE watch, and `mtimeMs` `|STALE_MCP` sentinel.
- Budgets (live tok primary; KB fallback; $/1M in/out/cache):
  * `N4H` (Neon High/bare): `T:16/22` `155k/180k` (`220/300KB`) `UP>=145k` `ETR<=2` `$3/$15/$0.15`; planner/`cplan`/`xplan` & `[MODEL: NEON_HIGH]`.
  * `N4X` (Neon XHigh/Extra): `T:10/14` `120k/160k` (`180/240KB`) `UP>=100k` `ETR<=2` `V_OUT>60k` `$3/$15/$0.15`; non-step analysis only (!S2).
  * `C4H`/`C4M` (Carbon High/XHigh/Med): `T:16/22` `130k/170k` (`220/300KB`) `UP>=120k` `ETR<=2` `$3/$15/$0.15`; S1 plan/audit only (!S2).
  * `HE4X` (Helium Extra/XHigh): `T:26/36` `180k/220k` (`250/320KB`) `UP>=170k` `ETR<=3` `V_OUT>60k` `$1.50/$7.50/$0.075`; multi-file S2.
  * `HE4H` (Helium High/bare): `T:32/44` `190k/230k` (`280/350KB`) `UP>=180k` `ETR<=3` `$1.50/$7.50/$0.075`; standard S2.
  * `RET` (`Hydrogen`/`Argon`/`Flash`/`Claude`/`Opus`/`Sonnet`/`2.5`/`GPT-OSS`/`Pro`/`Ultra`/`Low`/non-Carbon `Med`): `T:1/16` `120k/160k` (`180/250KB`) `UP>=110k`; forces `ST:WARN`+`ACT:SWITCH_MODEL`.
  * `UNK`: Std `T:50/70`, Adv `T:80/100` (`600/800KB`, `190k/230k`, `UP>=180k`, `ETR<=5`).
- 1-Call `/resume` & Handoff: `session_get_health(resume:true,conversation_id,workspace_path)` rehydrates Turn 1 (`[PG_GATE]`,`[SPRINT_READY]`,`[WAVE_QUEUE]`,`[UNCLOSED_STEP_WARNING]`, Anti-Zombie guard, 0 spawns; `session_resume_state` Lazy). `resolveUnifiedNextDropdown` unifies `NEXT_DROPDOWN`; `evaluateResumeModelCompatibility` enforces `TURN0_WRONG_MODEL_HALT`. `session_export_state` writes `<6KB` handoff (`working_tree_hash`,`plan_nonce`,open defects).
- Actions/Lazy: `KV:TTL_PAUSE` (idle info); `KV:COLLAPSE`+`ACT:MIGRATE_CACHE_RESET` (intra-turn drops); `ACT:REANCHOR` (`session_reanchor_constraints`); `HOST:WAL`/`HOST:RAM` (advisory); `session_inspect_lineage` (`[ANIR:DAG]`).
- SEP-1865 Cockpit (`ui://session-guard/cockpit.html`): 2 app-only tools (`session_open_cockpit`,`session_refresh_cockpit`; `visibility:["app"]`), `context_telemetry.js` Dual-Cap, Plans & Archives WAL bridge.
- Read-Only `plans.db` WAL (`!EXTERNAL_SQLITE_WAL_LOCK`): Open `{readOnly:true}` with `sqlite_master` guards; never write `-wal`/`-shm`. `readPlanningHudFromSqlite` reads scalar `workspace_state` HUD (fallback `readPlanningStateFromSqlite`+JSON/JSONL); `readOpenPlanningDefects` lists open defects; `getPlansDbStatSignature` keys cockpit refresh on `plans.db`+`-wal`.
