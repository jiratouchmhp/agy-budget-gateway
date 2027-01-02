package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// The same words as in client/agy-connect-vscode/src/gatewayProblems.js, for people in a terminal.
const (
	problemSignedOut     = "You are signed out. Run agy-connect login, then try again."
	problemCopilotOff    = "Your admin has turned off GitHub Copilot for company models."
	problemClaudeCodeOff = "Your admin has turned off Claude Code for company models."
	problemCodexOff      = "Your admin has turned off Codex for company models."
	problemNotApproved   = "Your company only allows approved tools for its models. Ask your admin about GitHub Copilot."
	problemProjectTeam   = "This repository charges a project team you cannot use any more. Ask the project owner, or remove .agy-project."
	problemNoAccess      = "Your company does not let you use its models right now. Ask your admin."
	problemBudget        = "You have used your allowance."
	problemOrgBudget     = "The organization budget for this month is used up."
	problemRunTopUp      = "Run 'agy-connect topup' to ask for more."
	problemAskForMore    = "You can ask for more in the portal. " + problemRunTopUp
	problemAdminsTold    = "Your admins have been told."
	problemTooExpensive  = "This request costs more than your company allows for one request. Start a new chat or pick a cheaper model."
	problemChatTooLong   = "This chat is too long for one request. Start a new chat."
	problemToolBlocked   = "Your company has blocked a tool that Copilot wants to use. Ask your admin about it."
	problemTooManyTools  = "Copilot has more tools switched on than your company allows. Turn some of them off in the chat."
	problemPromptStopped = "A safety check stopped this message. It may hold a password, personal data, or text that looks like an attack. Change it and try again."
	problemAnswerStopped = "A safety check stopped this answer. Try to ask in a different way."
	problemWrongModel    = "You cannot use this model right now. Pick another model."
	problemUpdate        = "This version of AI Enterprise Gateway is too old. Run agy-connect update, then try again."
	problemBadRequest    = "The gateway could not use this request"

	maxProblemMessageRunes = 300
	maxTeamNameRunes       = 120
)

var (
	firstEventRE        = regexp.MustCompile(`(?m)^data:\s*(.+)$`)
	tooLongRE           = regexp.MustCompile(`(?i)ContextWindowExceeded|(?:prompt|input) is too long|maximum context length|input token count.*exceeds|exceeds the maximum number of tokens`)
	modelArmorTempRE    = regexp.MustCompile(`Model Armor .*temporarily`)
	technicalRE         = regexp.MustCompile(`^[A-Z][A-Z0-9_]{3,}:|litellm|[{}<>]|\w(?:Error|Exception)\b`)
	refusalCodePrefixRE = regexp.MustCompile(`^([A-Z][A-Z0-9_]{2,}):`)
)

// gatewayRefusal is an answer in which the Gateway, or the broker, refuses a call.
type gatewayRefusal struct {
	status         int
	category       string
	code           string
	message        string
	triggeredScope string
	teamID         string
	teamName       string
	topUpURL       string
	portalURL      string
	toolLabel      string
}

func readGatewayRefusal(status int, headers http.Header, body []byte) gatewayRefusal {
	var answer map[string]any
	if json.Unmarshal(body, &answer) != nil {
		// The Gateway may have started to stream already. Then the reason is in the first event.
		if event := firstEventRE.FindSubmatch(body); event != nil {
			_ = json.Unmarshal(event[1], &answer)
		}
	}
	problem, _ := answer["error"].(map[string]any)
	detailObj, _ := answer["detail"].(map[string]any)
	detailProblem, _ := detailObj["error"].(map[string]any)
	return gatewayRefusal{
		status:         status,
		category:       strings.ToLower(strings.TrimSpace(headers.Get("X-AGY-Block-Category"))),
		code:           strings.ToUpper(firstText(headers.Get("X-AGY-Error-Code"), answer["code"], problem["code"], detailObj["code"], detailProblem["code"])),
		message:        firstText(problem["message"], answer["error"], detailProblem["message"], detailObj["error"], detailObj["message"], answer["detail"], answer["message"]),
		triggeredScope: strings.ToLower(strings.TrimSpace(firstText(headers.Get("X-AGY-Triggered-Scope"), answer["triggeredScope"], problem["triggeredScope"]))),
		teamID:         sanitizeInlineLabel(headers.Get("X-AGY-Team-Id"), maxTeamNameRunes),
		teamName:       sanitizeInlineLabel(headers.Get("X-AGY-Team-Name"), maxTeamNameRunes),
		topUpURL:       strings.TrimSpace(headers.Get("X-AGY-Topup-Url")),
	}
}

func sanitizeInlineLabel(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || containsControlChars(trimmed) {
		return ""
	}
	if runes := []rune(trimmed); len(runes) > maxRunes {
		return strings.TrimSpace(string(runes[:maxRunes]))
	}
	return trimmed
}

func sanitizeSafeHTTPURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || containsControlChars(trimmed) || strings.ContainsAny(trimmed, " \t") {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil {
		return ""
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return ""
	}
	if strings.EqualFold(u.Scheme, "http") {
		if !isLoopbackLocalhostName(host) {
			return ""
		}
	} else if !strings.EqualFold(u.Scheme, "https") {
		return ""
	}
	if policy, pErr := loadEffectiveHostPolicy("", nil, nil); pErr != nil {
		return ""
	} else if policy != nil && policy.RequirePinned && policy.checkHost("url", host) != nil {
		return ""
	}
	return strings.TrimRight(trimmed, "/")
}

func firstText(values ...any) string {
	for _, value := range values {
		if text, ok := value.(string); ok && strings.TrimSpace(text) != "" {
			return strings.TrimSpace(text)
		}
	}
	return ""
}

func (r gatewayRefusal) is(code string) bool {
	return r.code == code || strings.HasPrefix(r.message, code)
}

// plainMessage is the Gateway's own text. Codes, class names, JSON and markup are meant for logs.
func (r gatewayRefusal) plainMessage() string {
	if technicalRE.MatchString(r.message) {
		return ""
	}
	if runes := []rune(r.message); len(runes) > maxProblemMessageRunes {
		return string(runes[:maxProblemMessageRunes]) + "…"
	}
	return r.message
}

func ensureSentenceEnd(text string) string {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return ""
	}
	last := trimmed[len(trimmed)-1]
	if last == '.' || last == '?' || strings.HasSuffix(trimmed, "…") {
		return trimmed
	}
	return trimmed + "."
}

func (r gatewayRefusal) budgetReason(plain, portalURL string) string {
	lead := plain
	if r.triggeredScope == "team_monthly" && r.teamName != "" {
		switch {
		case lead == "":
			lead = fmt.Sprintf("The %s budget for this month is used up.", r.teamName)
		case strings.Contains(strings.ToLower(lead), strings.ToLower(r.teamName)):
			// Gateway already named the team cleanly.
		case strings.HasPrefix(lead, "Your team's "):
			lead = fmt.Sprintf("The %s %s", r.teamName, strings.TrimPrefix(lead, "Your team's "))
		case strings.HasPrefix(lead, "Your team "):
			lead = fmt.Sprintf("Your team (%s) %s", r.teamName, strings.TrimPrefix(lead, "Your team "))
		default:
			lead = fmt.Sprintf("The %s budget for this month is used up. %s", r.teamName, lead)
		}
	}
	if lead == "" {
		if r.triggeredScope == "org_monthly" {
			lead = problemOrgBudget
		} else {
			lead = problemBudget
		}
	}
	lead = ensureSentenceEnd(lead)

	if r.triggeredScope == "org_monthly" {
		if strings.Contains(lead, problemAdminsTold) {
			return lead
		}
		return lead + " " + problemAdminsTold
	}

	link := sanitizeSafeHTTPURL(firstText(r.topUpURL, portalURL, r.portalURL))
	if link != "" {
		if strings.Contains(lead, link) {
			return lead + " " + problemRunTopUp
		}
		return fmt.Sprintf("%s You can ask for more at %s. %s", lead, link, problemRunTopUp)
	}
	return lead + " " + problemAskForMore
}

// finalReason says in plain words why another try cannot help. It is empty when one can.
func (r gatewayRefusal) finalReason() string {
	return r.finalReasonWithPortal(r.portalURL)
}

// finalReasonWithPortal formats finalReason using an optional configured portal URL for budget stops.
func (r gatewayRefusal) finalReasonWithPortal(portalURL string) string {
	plain := r.plainMessage()
	customTool := strings.TrimSpace(r.toolLabel)
	switch {
	case r.is("COPILOT_DISABLED"):
		return problemCopilotOff
	case r.is("CLAUDE_CODE_DISABLED"):
		return problemClaudeCodeOff
	case r.is("CODEX_DISABLED"):
		return problemCodexOff
	case r.is("NON_ANTIGRAVITY_CLIENT_BLOCKED"):
		if customTool != "" {
			return fmt.Sprintf("Your company only allows approved tools for its models. Ask your admin about %s.", customTool)
		}
		return problemNotApproved
	case r.status == http.StatusUpgradeRequired, r.is("CLIENT_VERSION_UNSUPPORTED"), r.is("CLIENT_UPGRADE_REQUIRED"):
		return problemUpdate
	case r.status == http.StatusUnauthorized, r.is("LOCAL_AUTH_DISABLED"):
		return problemSignedOut
	case r.is("TEAM_MEMBERSHIP_REQUIRED"), r.is("COHORT_EXPIRED"), r.is("TEAM_INACTIVE"):
		return problemProjectTeam
	case r.is("MODEL_ARMOR_RESPONSE_BLOCKED"):
		return problemAnswerStopped
	case r.is("MODEL_ARMOR_UNAVAILABLE"), r.is("MODEL_ARMOR_RATE_LIMITED"), modelArmorTempRE.MatchString(r.message), r.category == "guardrail" && r.status >= 500:
		return ""
	case r.category == "guardrail":
		return problemPromptStopped
	case r.is("REQUEST_COST_LIMIT_EXCEEDED"):
		return problemTooExpensive
	case r.is("REQUEST_TOKEN_LIMIT_EXCEEDED"), r.status == http.StatusRequestEntityTooLarge, tooLongRE.MatchString(r.message):
		return problemChatTooLong
	case r.category == "budget":
		return r.budgetReason(plain, portalURL)
	case r.is("TOOL_SCHEMA_LIMIT_EXCEEDED"):
		if customTool != "" {
			return fmt.Sprintf("%s has more tools switched on than your company allows. Turn some of them off in the chat.", customTool)
		}
		return problemTooManyTools
	case r.category == "tool_policy":
		if customTool != "" {
			return fmt.Sprintf("Your company has blocked a tool that %s wants to use. Ask your admin about it.", customTool)
		}
		return problemToolBlocked
	case r.category == "model_policy", r.status == http.StatusNotFound:
		return problemWrongModel
	case r.status == http.StatusForbidden:
		return problemNoAccess
	case r.status < http.StatusBadRequest, r.status == http.StatusTooManyRequests, r.status == http.StatusRequestTimeout, r.status == http.StatusConflict, r.status >= 500:
		return ""
	case plain != "":
		return problemBadRequest + ": " + plain
	default:
		return problemBadRequest + "."
	}
}
