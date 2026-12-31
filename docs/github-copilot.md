# GitHub Copilot in VS Code

Developers can use your company's models in GitHub Copilot Chat in VS Code. They install the same extension that connects Antigravity and sign in once.

This page is for the IT admin who sets it up. Follow it from top to bottom.

## What you get

| What | In Copilot Chat |
| :--- | :--- |
| **Models** | Developers see the models you allow for their team, listed under your company's name. Effort levels, context size, pictures, and tools work. |
| **Sign-in** | One sign-in covers Antigravity and Copilot. No API key is stored on the laptop. The models disappear when the developer signs out. |
| **Budgets and safety checks** | The same as for Antigravity. When a budget is used up, the chat shows the reason right away. |
| **Reports** | Cost and usage reports list GitHub Copilot as its own app. |
| **GitHub account** | Not needed to chat with your models. A Copilot seat is not needed either. |

```mermaid
flowchart LR
    CHAT["Copilot Chat\nin VS Code"] -->|"your models"| EXT["Antigravity Connect\nextension"]
    EXT --> GW["Your gateway\n(budgets, safety checks, reports)"]
    GW --> MODELS["Your models"]
    CHAT -.->|"GitHub's own models"| GH["GitHub"]
    TYPING["Inline suggestions,\nsemantic search"] -.-> GH
```

Chats with your models go straight from the laptop to your gateway. Everything on a dotted line goes to GitHub.

## Before you start

- **VS Code 1.147 or newer** on the laptops. We tested with 1.151.1. Antigravity keeps working on older versions.
- **Antigravity Connect extension 1.4.0 or newer.** It updates itself unless you turned that off. Copilot gets the models from this extension, so the `agy-connect` program alone is not enough.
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

We have not tested this step with a real Copilot Business or Copilot Enterprise account. Try it with one developer before you tell everyone.

### 2. In the console

1. Open **Units & teams** and set the name of your organization before the rollout. Copilot shows it above your models, cut to 40 characters. A new installation says **Enterprise AI Platform**.
2. Open **Settings → Workstations** and check that **GitHub Copilot** is on. The switch covers the whole company. It is on by default, but stays off after an upgrade if only Antigravity was allowed before.
3. Turn on **Approved tools only** if the gateway should refuse every tool except Antigravity and the ones switched on here. CI tokens and static keys are not checked.
4. Save. Changes reach laptops within about five minutes.
5. Open **Models** and check that every team has at least one model it may use.

The gateway looks up each model's context size, longest answer, and picture support in LiteLLM's model data. If one of them is wrong, correct it in **Models**. The longest answer always stays below half of the context size.

Each tool tells the gateway its own name, and a name can be faked. So treat both switches as policy settings and not as a security wall. Sign-in, budgets, and safety checks always apply.

### 3. On the laptop

Developers who already use the extension for Antigravity start at step 3.

1. Open **Connect tools** in the console, choose **VS Code**, and install the extension.
2. Click **Connect in VS Code** and confirm the server name in VS Code.
3. Open Copilot Chat. Check that **Session Target**, below the chat box, says **Copilot**.
4. Open the model list in the chat box and pick a model under your organization's name. The heading is **Company gateway** if you have more than one active organization, or if the extension came from a marketplace.

[Onboarding](onboarding.md#3-zero-terminal-rollout-and-agy-connect-cli) has more ways to install the extension. MDM kits stop working after an upgrade, a new organization name, or a second organization, so download them again. Laptops that already have the extension show a new name after its next update.

## Check that it works

1. Pick one of your models in Copilot Chat and ask "What is in this folder?" Copilot looks at the folder and answers.
2. Open **Costs** in the console. **GitHub Copilot** is listed under **Apps**.
3. In **Budgets → User caps**, set the cap of a test user to `$0` and send a message as that user. The chat says why it stopped. Put the old cap back afterwards.

## What stays with GitHub

These limits come from GitHub and VS Code.

| What | What happens |
| :--- | :--- |
| **Inline suggestions** (the grey text while you type) and semantic search | They always use GitHub and need a Copilot seat ([VS Code docs](https://code.visualstudio.com/docs/agent-customization/model-providers#_bring-your-own-language-model-key)). |
| **GitHub's own models** | They stay in the list until a GitHub admin [turns them off](#1-on-github). Chats with them go to GitHub. Your budgets, safety checks, and reports do not cover them. |
| **Chat titles and commit messages** | VS Code uses GitHub's models for them [by default](https://code.visualstudio.com/docs/agent-customization/language-models#_change-the-model-for-utility-tasks). On the first sign-in, if the developer has not set `chat.byokUtilityModelDefault`, the extension sets it to `mainAgent`, so they use the chosen model instead. If the developer changes it back later, their choice is kept. It removes `mainAgent` at sign-out (and tries again on the next start if `settings.json` could not be saved). If the developer uninstalls the extension while VS Code is closed, the setting may stay. |

Not covered:

- **SSH, WSL, and dev container windows.** VS Code does not show models from extensions there yet ([open issue](https://github.com/microsoft/vscode/issues/348630)).
- **Stop in the middle of an answer.** Stop ends Copilot's work, but VS Code does not tell the extension yet. The answer that is being written at that moment runs to its end and counts toward the budget ([open issue](https://github.com/microsoft/vscode/issues/340983)).
- **The old Local mode.** Only **Copilot** is supported as the **Session Target**. VS Code [removes Local by February 2027](https://code.visualstudio.com/docs/agents/run/move-to-copilot).
- **The Copilot CLI.** It is planned for the next client version.
- **JetBrains, Visual Studio, Xcode, and the Copilot desktop app.**

## Fix problems

Look first at the **GitHub Copilot** card on the **Connection** tab of the Antigravity panel in VS Code. It often names the reason.

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| None of your models are in the list | Something on the laptop is too old, or a switch is off | Check in this order: the developer is signed in, VS Code is 1.147 or newer, the extension is 1.4.0 or newer, **GitHub Copilot** is on in the console, the team has an allowed model, and the VS Code setting `chat.agentHost.byokModels.enabled` is on (it is by default). |
| People with a Copilot Business or Copilot Enterprise seat do not see your models, but others do | The policy on GitHub is off | Ask a GitHub admin to [turn it on](#1-on-github). |
| Your models are missing in an SSH, WSL, or dev container window | VS Code does not show them there yet ([open issue](https://github.com/microsoft/vscode/issues/348630)) | Open the project in a normal local window. |
| One of your models is missing | The team may not use it, or it cannot work with tools. Copilot lists only models that can. | Check the team's allowed models, or pick another model. |
| Every message to your models fails with `400 Bad Request` | The laptop finds its proxy through an automatic script (PAC). Copilot then sends its local traffic to that proxy ([open issue](https://github.com/microsoft/vscode/issues/351405)). | Set the environment variable `NO_PROXY=localhost,127.0.0.1,::1`, quit VS Code completely, and start it again. If `NO_PROXY` already has a value, add these three to it. |
| The chat says your admin has turned off GitHub Copilot. The gateway answers HTTP 403 with `COPILOT_DISABLED`. | The **GitHub Copilot** switch is off | Turn it on in **Settings → Workstations**. |
| Another tool gets HTTP 403 with `NON_ANTIGRAVITY_CLIENT_BLOCKED` | **Approved tools only** is on, and the tool is not on the list | Use an approved tool, or turn off **Approved tools only**. |
| The chat says the budget is used up | A personal, team, or company limit is reached | The developer asks for more in the Antigravity panel. An admin approves it in **Inbox**. |
| Long chats fail, or pictures are left out | The gateway has wrong limits for this model | Correct them in **Models**. |
| Chat titles or commit messages still use GitHub's models | The developer has their own value for `chat.byokUtilityModelDefault`, `chat.utilityModel`, or `chat.utilitySmallModel` | Set `chat.byokUtilityModelDefault` to `mainAgent` and reset the other two. |

## Turn it off

- **For everyone:** Switch off **GitHub Copilot** in **Settings → Workstations** and save. The models leave Copilot within about five minutes, and the gateway refuses calls that come from Copilot. Antigravity keeps working. Scripts can send `{"copilotEnabled": false}` to `PUT /api/v1/ops/settings`.
- **On one laptop:** Run **Antigravity Connect: Disconnect & Restore Original Config** in VS Code. This also disconnects Antigravity, because both use the same sign-in.

If you turned off GitHub's own models, turn them back on first. Otherwise Copilot has no models left.
