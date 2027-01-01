# GitHub Copilot

Developers can use your company's models in GitHub Copilot Chat in VS Code and in the GitHub Copilot CLI. They install the same extension or `agy-connect` program that connects Antigravity and sign in once.

This page is for the IT admin who sets it up. Follow it from top to bottom.

## What you get

| What | In Copilot Chat and Copilot CLI |
| :--- | :--- |
| **Models** | Developers see the models you allow for their team. In VS Code they appear under your company's name; in the CLI they appear under `company-gateway`. Effort levels, context size, pictures, and tools work. |
| **Sign-in** | One sign-in covers Antigravity and Copilot. No long-lived API key is stored on the laptop. The models disappear when the developer signs out. |
| **Budgets and safety checks** | The same as for Antigravity. When a budget reaches 90% and automatic downgrade is on, Copilot Chat and the Copilot CLI print one note at the start of the first downgraded reply in a chat (`Your budget is nearly used up, so <model> answers.`). When a budget is used up, Copilot shows the reason right away. Images and tool descriptions are not checked by the content check. |
| **Reports** | Cost and usage reports list **GitHub Copilot** (VS Code Chat) and **GitHub Copilot CLI** as their own apps. |
| **GitHub account** | Not needed to chat with your models. A Copilot seat is not needed either. |

```mermaid
flowchart LR
    CHAT["Copilot Chat\nin VS Code"] -->|"your models"| EXT["AI Enterprise Gateway\n(extension or agy-connect)"]
    CLI["Copilot CLI\nin terminal"] -->|"your models"| EXT
    EXT --> GW["Your gateway\n(budgets, safety checks, reports)"]
    GW --> MODELS["Your models"]
    CHAT -.->|"GitHub's own models"| GH["GitHub"]
    TYPING["Inline suggestions,\nsemantic search"] -.-> GH
```

Chats with your models go straight from the laptop to your gateway. Everything on a dotted line goes to GitHub.

## Before you start

- **For Copilot Chat in VS Code:** VS Code **1.147 or newer** (tested with 1.151.1) and the **AI Enterprise Gateway extension 1.4.0 or newer**. It updates itself unless you turned that off. Copilot Chat reads the models from the extension, so the `agy-connect` program alone is not enough for VS Code Chat. Antigravity keeps working on older VS Code versions.
- **For the Copilot CLI:** AI Enterprise Gateway **extension 1.5.0 or newer**, or the **`agy-connect` program 1.5.0 or newer**, plus the Copilot CLI (`@github/copilot`). Install `agy-connect` if developers run `copilot` outside VS Code, so traffic stays routed after VS Code closes.
- **A gateway and console that know Copilot.** Open **Settings → Workstations** in the console. If you see a **GitHub Copilot** switch, you are ready. If not, [upgrade](operations.md#upgrades-and-cloud-sql-backups) first.
- **A GitHub admin**, if your company has Copilot Business or Copilot Enterprise.
- **`NO_PROXY` on laptops that find their proxy through an automatic script (PAC).** Without it, chats with your models fail there. See [Fix problems](#fix-problems).

## Set it up

### 1. On GitHub

Skip this step if nobody has a Copilot Business or Copilot Enterprise seat.

1. Turn on the policy **Bring Your Own Language Model Key in VS Code**. Without it, your models do not show up in Copilot. Some GitHub pages call it **Bring Your Own Language Model Key in Select IDEs**.
2. To make all chats go through your gateway, turn off GitHub's own models too. Also set **Default availability for released models** to **Disabled**, or new GitHub models turn up by themselves.

| Where to click | Enterprise | Organization |
| :--- | :--- | :--- |
| The policy | **AI controls → Copilot** ([GitHub's steps](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/manage-enterprise-policies)) | **Settings → Copilot → Policies** ([GitHub's steps](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-organization/manage-policies)) |
| GitHub's own models | **AI controls → Copilot → Configure models** ([GitHub's steps](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/manage-availability-of-default-models)) | **Settings → Copilot → Models** ([GitHub's steps](https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-organization/manage-default-models)) |

If your organization belongs to an enterprise, the enterprise setting wins.

**Per-organization model rules end on 12 January 2027:** GitHub ends per-organization model targeting rules on 12 January 2027. If you relied on those rules to hide GitHub's models from specific organizations, verify that GitHub's own models remain switched off in your enterprise or organization settings.

**Additional GitHub and VS Code admin settings for routing all Copilot chat through your gateway:**

| Setting | What to configure |
| :--- | :--- |
| `ChatApprovedAccountOrganizations` | Limit VS Code Copilot to accounts in your approved GitHub organizations so developers cannot bypass policy with a personal account. |
| `ChatDefaultModel` | Set to `agy-gateway/<model>` (for example `agy-gateway/gemini-4-hydrogen`) so new chats start on one of your gateway models. |
| `ChatSessionsDecisionModels` | Turn off so VS Code does not send session titles to a GitHub decision model. |

We have not tested this step with a real Copilot Business or Copilot Enterprise account. Try it with one developer before you tell everyone.

### 2. In the console

1. Open **Units & teams** and set the name of your organization before the rollout. Copilot shows it above your models, cut to 40 characters. A new installation says **Enterprise AI Platform**.
2. Open **Settings → Workstations** and check that **GitHub Copilot** is on. The switch covers the whole company. It is on by default, but stays off after an upgrade if only Antigravity was allowed before.
3. Optional (client 1.6.0 or newer): choose the default Copilot models in the **Tools** box while **GitHub Copilot** is on:
   - **Start model for Copilot:** used for new Copilot chats and **Start Copilot CLI** when the developer has not picked a model yet. Leave it on **No default (use picker)** to let developers choose.
   - **Model for small Copilot tasks:** used for chat titles and commit messages (defaults to `gemini-4-hydrogen` on new installations; choose **Same as chat model** to keep using the picked model). Risky command checks stay on the chosen model.
4. Turn on **Approved tools only** if the gateway should refuse every tool except Antigravity and the ones switched on here. CI tokens and static keys are not checked.
5. Save. Changes reach laptops within about five minutes.
6. Open **Models** and check that every team has at least one model it may use.

The gateway looks up each model's context size, longest answer, and picture support in LiteLLM's model data. If one of them is wrong, correct it in **Models**. The longest answer always stays below half of the context size.

Each tool tells the gateway its own name, and a name can be faked. So treat both switches as policy settings and not as a security wall. Sign-in, budgets, and safety checks always apply.

### 3. On the laptop

Developers who already use the extension for Antigravity start at step 3.

1. Open **Connect tools** in the console, choose **VS Code**, and install the extension.
2. Click **Connect in VS Code** and confirm the server name in VS Code.
3. Open Copilot Chat. Check that **Session Target**, below the chat box, says **Copilot**.
4. Open the model list in the chat box and pick a model under your organization's name. The heading is **Company gateway** if you have more than one active organization, or if the extension came from a marketplace.

[Onboarding](onboarding.md#3-zero-terminal-rollout-and-agy-connect-cli) has more ways to install the extension. MDM kits stop working after an upgrade, a new organization name, or a second organization, so download them again. Laptops that already have the extension show a new name after its next update.

## GitHub Copilot CLI

The Copilot CLI needs version **1.5.0 or newer** of either the AI Enterprise Gateway extension or the `agy-connect` program.

1. Install the Copilot CLI on the laptop:

   ```bash
   npm install -g @github/copilot
   ```

2. Sign in with the AI Enterprise Gateway extension or with `agy-connect login`.
   - Your team's tool-capable models are added to `~/.copilot/providers.json` under the provider name `company-gateway` (or to the path in `COPILOT_PROVIDERS_CONFIG` or `COPILOT_HOME` when set to an absolute path).
   - No key is written into `providers.json`. The CLI runs a small command before each request to read a derived, localhost-only key from `~/.config/antigravity/copilot-cli.key` (mode `0600`). That key opens only the chat and model list on the local proxy.
3. Start the CLI with one of your models:
   - In VS Code, open the **GitHub Copilot** card on the **Connection** tab of the AI Enterprise Gateway panel and choose **Start Copilot CLI** (or run **AI Enterprise Gateway: Start Copilot CLI**).
   - In a terminal, run `copilot --model company-gateway/<model-id>`.
4. To keep a model as the default so developers can run `copilot` without `--model`, run this inside the CLI:

   ```text
   /config model company-gateway/<model-id>
   ```

**Using the CLI while VS Code is closed:** The extension's local proxy stops when VS Code closes. Developers who use the Copilot CLI without VS Code open should install `agy-connect` and sign in so its background service stays running. Both clients share the same `providers.json` entry and derived key, so a laptop can switch between them at any time.

**What happens on sign-out and existing files:** Signing out, disconnecting, reverting, uninstalling the extension, closing the last VS Code window (when the standalone `agy-connect` service is not running), or switching off **GitHub Copilot** in the console deletes `copilot-cli.key` and restores `providers.json` to its previous state (byte for byte if nothing else changed, or keeping any other providers and edits the developer added). If `providers.json` is not valid JSON or already contains another provider named `company-gateway`, AI Enterprise Gateway leaves it untouched.

## Check that it works

1. Pick one of your models in Copilot Chat and ask "What is in this folder?" Copilot looks at the folder and answers.
2. Optional, for the CLI: run `copilot --model company-gateway/<model-id>` and ask the same question.
3. Open **Costs** in the console. **GitHub Copilot** (and **GitHub Copilot CLI** if you tested it) are listed under **Apps**.
4. In **Budgets → User caps**, set the cap of a test user to `$0` and send a message as that user. Copilot says why it stopped. Put the old cap back afterwards.

## What stays with GitHub

These limits come from GitHub and VS Code.

| What | What happens |
| :--- | :--- |
| **Inline ghost-text suggestions** (the grey text while you type) and semantic search | They always go to GitHub and need a Copilot seat ([VS Code docs](https://code.visualstudio.com/docs/agent-customization/model-providers#_bring-your-own-language-model-key)). |
| **`github.com` chat, cloud agent, and mobile app** | They always go to GitHub. Your budgets, safety checks, and reports do not cover them. |
| **GitHub's own models** | They stay in the list until a GitHub admin [turns them off](#1-on-github). Chats with them go to GitHub. Your budgets, safety checks, and reports do not cover them. |
| **Chat titles and commit messages** | VS Code uses GitHub's models for them [by default](https://code.visualstudio.com/docs/agent-customization/language-models#_change-the-model-for-utility-tasks). On client 1.6.0 or newer, you can assign a gateway model using **Model for small Copilot tasks** in **Settings → Workstations** (risky command checks stay on the chosen model). On the first sign-in, if the developer has not set `chat.byokUtilityModelDefault`, the extension sets it to `mainAgent`, so they use the chosen model instead. If the developer changes it back later, their choice is kept. It removes `mainAgent` at sign-out (and tries again on the next start if `settings.json` could not be saved). If the developer uninstalls the extension while VS Code is closed, the setting may stay. |

Not covered:

- **SSH, WSL, and dev container windows in VS Code Copilot Chat.** VS Code does not show models from extensions there yet ([open issue](https://github.com/microsoft/vscode/issues/348630)). The Copilot CLI works in any terminal where AI Enterprise Gateway is signed in and running.
- **Stop in the middle of an answer in VS Code Copilot Chat.** Stop ends Copilot's work, but VS Code does not tell the extension yet. The answer that is being written at that moment runs to its end and counts toward the budget ([open issue](https://github.com/microsoft/vscode/issues/340983)).
- **The old Local mode.** Only **Copilot** is supported as the **Session Target**. VS Code [removes Local by February 2027](https://code.visualstudio.com/docs/agents/run/move-to-copilot).
- **JetBrains, Visual Studio, Xcode, and the Copilot desktop app.**

## Fix problems

Look first at the **GitHub Copilot** card on the **Connection** tab of the AI Enterprise Gateway panel in VS Code. It often names the reason.

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| None of your models are in the list | Something on the laptop is too old, or a switch is off | Check in this order: the developer is signed in, VS Code is 1.147 or newer, the extension is 1.4.0 or newer, **GitHub Copilot** is on in the console, the team has an allowed model, and the VS Code setting `chat.agentHost.byokModels.enabled` is on (it is by default). |
| People with a Copilot Business or Copilot Enterprise seat do not see your models, but others do | The policy on GitHub is off | Ask a GitHub admin to [turn it on](#1-on-github). |
| Your models are missing in an SSH, WSL, or dev container window | VS Code does not show them there yet ([open issue](https://github.com/microsoft/vscode/issues/348630)) | Open the project in a normal local window. |
| One of your models is missing | The team may not use it, or it cannot work with tools. Copilot lists only models that can. | Check the team's allowed models, or pick another model. |
| Every message to your models fails with `400 Bad Request` | The laptop finds its proxy through an automatic script (PAC). Copilot then sends its local traffic to that proxy ([open issue](https://github.com/microsoft/vscode/issues/351405)). | Set the environment variable `NO_PROXY=localhost,127.0.0.1,::1`, quit VS Code completely, and start it again. If `NO_PROXY` already has a value, add these three to it. |
| The chat says your admin has turned off GitHub Copilot. The gateway answers HTTP 403 with `COPILOT_DISABLED`. | The **GitHub Copilot** switch is off | Turn it on in **Settings → Workstations**. |
| Another tool gets HTTP 403 with `NON_ANTIGRAVITY_CLIENT_BLOCKED` | **Approved tools only** is on, and the tool is not on the list | Use an approved tool, or turn off **Approved tools only**. |
| The chat says the budget is used up | A personal, team, or company limit is reached | The developer asks for more in the AI Enterprise Gateway panel. An admin approves it in **Inbox**. |
| Long chats fail, or pictures are left out | The gateway has wrong limits for this model | Correct them in **Models**. |
| Chat titles or commit messages still use GitHub's models | The developer has their own value for `chat.byokUtilityModelDefault`, `chat.utilityModel`, or `chat.utilitySmallModel` | Set `chat.byokUtilityModelDefault` to `mainAgent` and reset the other two. |
| Copilot CLI cannot connect to the local provider | The local proxy is not running (for example, VS Code is closed and the `agy-connect` service is not installed) | Open VS Code while signed in, or install `agy-connect` 1.5.0+ and run `agy-connect login`. |
| Copilot CLI has no company models, and the panel or `agy-connect doctor` warns about `providers.json` | `providers.json` is not valid strict JSON (for example, it has a comment), or already has another provider named `company-gateway` | Fix the JSON syntax or rename the other provider, then refresh or wait for the next sync. |
| Copilot CLI shows `400` or `402` with a plain message | The local proxy translates final gateway refusals into `400` (or `402` for budget limits) so the CLI prints the reason right away instead of retrying | Follow the printed message (for example, ask for more budget or ask an admin to check the **GitHub Copilot** switch). |

## Turn it off

- **For everyone:** Switch off **GitHub Copilot** in **Settings → Workstations** and save. The models leave Copilot within about five minutes, and the gateway refuses calls that come from Copilot. Antigravity keeps working. Scripts can send `{"copilotEnabled": false}` to `PUT /api/v1/ops/settings`.
- **On one laptop:** Run **AI Enterprise Gateway: Disconnect & Restore Original Config** in VS Code (or `agy-connect revert --yes` for the standalone program). This also disconnects Antigravity and restores `providers.json`, because they use the same sign-in.

If you turned off GitHub's own models, turn them back on first. Otherwise Copilot has no models left.
