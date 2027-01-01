package main

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
)

// The same words as in client/agy-connect-vscode/src/gatewayProblems.js, for people in a terminal.
const (
	problemSignedOut     = "You are signed out. Run agy-connect login, then try again."
	problemCopilotOff    = "Your admin has turned off GitHub Copilot for company models."
	problemNotApproved   = "Your company only allows approved tools for its models. Ask your admin about GitHub Copilot."
	problemNoAccess      = "Your company does not let you use its models right now. Ask your admin."
	problemBudget        = "You have used your allowance."
	problemAskForMore    = "You can ask for more in the portal."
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
)

var (
	firstEventRE     = regexp.MustCompile(`(?m)^data:\s*(.+)$`)
	tooLongRE        = regexp.MustCompile(`(?i)ContextWindowExceeded|(?:prompt|input) is too long|maximum context length|input token count.*exceeds|exceeds the maximum number of tokens`)
	modelArmorTempRE = regexp.MustCompile(`Model Armor .*temporarily`)
	technicalRE      = regexp.MustCompile(`^[A-Z][A-Z0-9_]{3,}:|litellm|[{}<>]|\w(?:Error|Exception)\b`)
)

// gatewayRefusal is an answer in which the Gateway, or the broker, refuses a call.
type gatewayRefusal struct {
	status   int
	category string
	code     string
	message  string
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
	return gatewayRefusal{
		status:   status,
		category: strings.ToLower(strings.TrimSpace(headers.Get("X-AGY-Block-Category"))),
		code:     strings.ToUpper(firstText(headers.Get("X-AGY-Error-Code"), answer["code"], problem["code"])),
		message:  firstText(problem["message"], answer["error"], answer["detail"], answer["message"]),
	}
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

// finalReason says in plain words why another try cannot help. It is empty when one can.
func (r gatewayRefusal) finalReason() string {
	plain := r.plainMessage()
	switch {
	case r.is("COPILOT_DISABLED"):
		return problemCopilotOff
	case r.is("NON_ANTIGRAVITY_CLIENT_BLOCKED"):
		return problemNotApproved
	case r.status == http.StatusUpgradeRequired, r.is("CLIENT_VERSION_UNSUPPORTED"), r.is("CLIENT_UPGRADE_REQUIRED"):
		return problemUpdate
	case r.status == http.StatusUnauthorized, r.is("LOCAL_AUTH_DISABLED"):
		return problemSignedOut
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
		return firstText(plain, problemBudget) + " " + problemAskForMore
	case r.is("TOOL_SCHEMA_LIMIT_EXCEEDED"):
		return problemTooManyTools
	case r.category == "tool_policy":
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
