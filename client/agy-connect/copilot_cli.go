package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// The GitHub Copilot CLI reads extra models from providers.json. We add one provider that points to the local
// proxy. Before every request the CLI runs a command that prints the key, so there is no key in that file.
//
// client/agy-connect-vscode/src/copilotCli.js does the same with the same files, so that people can switch
// between the extension and this program.

const (
	copilotCLISurface   = "copilot-cli"
	copilotProviderName = "company-gateway"

	copilotHomeEnv      = "COPILOT_HOME"
	copilotProvidersEnv = "COPILOT_PROVIDERS_CONFIG"

	// Changes in the console reach the laptops within about five minutes.
	copilotCLISyncInterval = 5 * time.Minute
	copilotCLIListTimeout  = 15 * time.Second

	// For an older Gateway, which sends nothing but the IDs.
	defaultContextTokens = 128000
	defaultOutputTokens  = 8192

	copilotCLIRemoved    = "Removed the company models from the GitHub Copilot CLI"
	copilotCLINotRemoved = "Could not remove the company models from the GitHub Copilot CLI"
)

// The ID comes from the Gateway, and people paste the command into a shell.
var shellSafeModelIDRE = regexp.MustCompile(`^[\w./:@-]+$`)

// copilotProvider and copilotModel are entries of providers.json. The CLI refuses the whole file when it does
// not know a shape, so there are no fields of our own.
type copilotProvider struct {
	Name          string            `json:"name"`
	Type          string            `json:"type"`
	BaseURL       string            `json:"baseUrl"`
	APIKeyCommand string            `json:"apiKeyCommand"`
	Headers       map[string]string `json:"headers"`
}

// copilotModel has no maxOutputTokens. The CLI would ask for that much every time, and the Gateway would hold
// the money for all of it.
type copilotModel struct {
	ID                     string              `json:"id"`
	ModelID                string              `json:"modelId,omitempty"`
	Name                   string              `json:"name"`
	Provider               string              `json:"provider"`
	MaxPromptTokens        int64               `json:"maxPromptTokens"`
	MaxContextWindowTokens int64               `json:"maxContextWindowTokens"`
	Capabilities           copilotCapabilities `json:"capabilities"`
}

// CopilotSettings matches broker copilotSettings returned on POST /token and GET /me/usage.
type CopilotSettings struct {
	Enabled          bool    `json:"enabled"`
	DefaultModelID   *string `json:"defaultModelId,omitempty"`
	SmallTaskModelID *string `json:"smallTaskModelId,omitempty"`
}

func cloneCopilotSettings(src *CopilotSettings) *CopilotSettings {
	if src == nil {
		return nil
	}
	cp := *src
	cp.DefaultModelID = cloneStringPtr(src.DefaultModelID)
	cp.SmallTaskModelID = cloneStringPtr(src.SmallTaskModelID)
	return &cp
}

func copilotModelAlias(id string) string {
	lower := strings.ToLower(id)
	if strings.HasPrefix(lower, "claude-opus-5-6") || strings.HasPrefix(lower, "claude-opus-5.6") {
		return "claude-opus-5.5"
	}
	return ""
}

type copilotCapabilities struct {
	Supports copilotSupports `json:"supports"`
}

type copilotSupports struct {
	Vision          bool     `json:"vision"`
	ToolCalls       bool     `json:"toolCalls"`
	ReasoningEffort []string `json:"reasoning_effort,omitempty"`
}

// copilotCLIState remembers the user's file from before our first change. Original is nil when there was none.
type copilotCLIState struct {
	ProvidersPath  string  `json:"providersPath"`
	Original       *string `json:"original"`
	DefaultModelID string  `json:"defaultModelId,omitempty"`
}

// deriveCopilotCLIKey returns the key of the Copilot CLI. Everybody with the local secret can work it out, but
// nobody can get the local secret from it.
func deriveCopilotCLIKey(localSecret string) string {
	mac := hmac.New(sha256.New, []byte(localSecret))
	mac.Write([]byte("copilot-cli"))
	return hex.EncodeToString(mac.Sum(nil))
}

// copilotKeyCommand prints "<hmacHex>.<base64urlNoPad(utf8(cwd))>" so the local proxy can attribute
// each request to the directory the CLI ran in. The CLI runs it with sh, or with cmd.exe on Windows.
func copilotKeyCommand(goos, keyPath string) string {
	return derivedKeyCommand(goos, copilotCLISurface, keyPath)
}

func (m *ConfigManager) CopilotCLIKeyPath() string {
	return filepath.Join(m.AntigravityConfigDir(), "copilot-cli.key")
}

func (m *ConfigManager) CopilotCLIStatePath() string {
	return filepath.Join(m.AntigravityConfigDir(), "copilot-cli.json")
}

// copilotProvidersPath finds the file like the CLI does. We skip a relative path, because it means another file
// in every folder.
func (m *ConfigManager) copilotProvidersPath() string {
	getenv := m.EnvLookup
	if getenv == nil {
		getenv = os.Getenv
	}
	if path := getenv(copilotProvidersEnv); filepath.IsAbs(path) {
		return path
	}
	dir := getenv(copilotHomeEnv)
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(m.HomeDir, ".copilot")
	}
	return filepath.Join(dir, "providers.json")
}

// AddCopilotCLI gives the models to the Copilot CLI or brings them up to date. It writes only when something
// changed, so it can run often. Without models it takes our entry out.
func (m *ConfigManager) AddCopilotCLI(port int, localSecret string, models []copilotModel) (bool, error) {
	return m.addCopilotCLI(port, localSecret, models, "", false)
}

// AddCopilotCLIWithDefault updates Copilot CLI models and records the optional preferred default model ID
// (clearing any cached default when defaultModelID is empty).
func (m *ConfigManager) AddCopilotCLIWithDefault(port int, localSecret string, models []copilotModel, defaultModelID string) (bool, error) {
	return m.addCopilotCLI(port, localSecret, models, defaultModelID, true)
}

func normalizeCopilotDefaultModelID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	return strings.TrimPrefix(trimmed, copilotProviderName+"/")
}

func (m *ConfigManager) addCopilotCLI(port int, localSecret string, models []copilotModel, defaultModelID string, setDefault bool) (bool, error) {
	if len(models) == 0 {
		return m.RemoveCopilotCLI()
	}
	state, err := m.loadCopilotCLIState()
	if err != nil {
		return false, err
	}
	path := m.copilotProvidersPath()
	if state != nil {
		path = state.ProvidersPath
	}
	text, err := readTextFile(path)
	if err != nil {
		return false, err
	}
	current, err := parseCopilotProviders(text)
	if err != nil {
		return false, fmt.Errorf("%s: %w", path, err)
	}
	if current.hasForeignProvider() {
		return false, fmt.Errorf("%s already has another provider called %s", path, copilotProviderName)
	}

	next, hadOurs := current.withoutOurs()
	if state == nil && hadOurs {
		// Somebody deleted the state file. Without it our entry would stay for ever.
		text = next.textOrNil()
	}
	next.providers = append(next.providers, plainJSON(copilotProvider{
		Name:          copilotProviderName,
		Type:          "openai",
		BaseURL:       fmt.Sprintf("http://127.0.0.1:%d/v1", port),
		APIKeyCommand: copilotKeyCommand(m.effectiveOS(), m.CopilotCLIKeyPath()),
		Headers:       map[string]string{AttributionClientSurfaceHeader: copilotCLISurface},
	}))
	for _, model := range models {
		if model.ModelID == "" {
			model.ModelID = copilotModelAlias(model.ID)
		}
		next.models = append(next.models, plainJSON(model))
	}

	// Write providers.json BEFORE the key and state marker files so a write failure never
	// falsely marks the Copilot CLI ready.
	changed := !next.equals(current)
	if changed {
		if err := writeCopilotProviders(path, next.render()); err != nil {
			return false, err
		}
	}

	key := deriveCopilotCLIKey(localSecret) + "\n"
	if saved, _ := readTextFile(m.CopilotCLIKeyPath()); saved == nil || *saved != key {
		if err := writeFileAtomic(m.CopilotCLIKeyPath(), []byte(key), 0o600, 0o700); err != nil {
			return false, err
		}
	}

	normDefault := normalizeCopilotDefaultModelID(defaultModelID)
	switch {
	case state == nil:
		newState := copilotCLIState{ProvidersPath: path, Original: text}
		if setDefault {
			newState.DefaultModelID = normDefault
		}
		content := append(plainJSON(newState), '\n')
		if err := writeFileAtomic(m.CopilotCLIStatePath(), content, 0o600, 0o700); err != nil {
			return false, err
		}
	case setDefault && state.DefaultModelID != normDefault:
		updatedState := *state
		updatedState.DefaultModelID = normDefault
		content := append(plainJSON(updatedState), '\n')
		if err := writeFileAtomic(m.CopilotCLIStatePath(), content, 0o600, 0o700); err != nil {
			return false, err
		}
	}
	return changed, nil
}

// RemoveCopilotCLI takes the key and our entry away, and says whether there was an entry. The user's file is as
// it was before, byte for byte, unless the user changed it in the meantime. Those changes stay.
func (m *ConfigManager) RemoveCopilotCLI() (bool, error) {
	keyErr := removeIfThere(m.CopilotCLIKeyPath())
	state, err := m.loadCopilotCLIState()
	if err != nil {
		return false, errors.Join(keyErr, err)
	}
	removed := false
	if state != nil {
		// After an error the state file stays, so that the next try can finish the work.
		if removed, err = m.restoreCopilotProviders(state); err != nil {
			return false, errors.Join(keyErr, err)
		}
	} else {
		// Fallback when copilot-cli.json is missing or corrupt: strip our managed provider
		// entry from providers.json so Copilot CLI is not left pointing at a dead localhost port.
		if removed, err = m.stripCopilotProvidersWithoutState(); err != nil {
			return false, errors.Join(keyErr, err)
		}
	}
	return removed, errors.Join(keyErr, removeIfThere(m.CopilotCLIStatePath()))
}

func (m *ConfigManager) stripCopilotProvidersWithoutState() (bool, error) {
	path := m.copilotProvidersPath()
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	current, err := parseCopilotProviders(text)
	if err != nil {
		return false, nil
	}
	rest, hadOurs := current.withoutOurs()
	if !hadOurs {
		return false, nil
	}
	if rest.textOrNil() != nil {
		return true, writeCopilotProviders(path, rest.render())
	}
	if err := removeIfThere(followLink(path)); err != nil {
		return false, err
	}
	dir := filepath.Join(m.HomeDir, ".copilot")
	if info, err := os.Lstat(dir); err == nil && info.IsDir() && filepath.Dir(path) == dir {
		_ = os.Remove(dir)
	}
	return true, nil
}

func (m *ConfigManager) restoreCopilotProviders(state *copilotCLIState) (bool, error) {
	path := state.ProvidersPath
	text, err := readTextFile(path)
	if err != nil || text == nil {
		return false, err
	}
	current, err := parseCopilotProviders(text)
	if err != nil {
		return false, nil // The user is in the middle of something
	}
	rest, hadOurs := current.withoutOurs()
	if !hadOurs {
		return false, nil
	}
	before, err := parseCopilotProviders(state.Original)
	if err != nil || !rest.equals(before) {
		return true, writeCopilotProviders(path, rest.render())
	}
	if state.Original != nil {
		if *text == *state.Original {
			return false, nil
		}
		return hadOurs, writeCopilotProviders(path, []byte(*state.Original))
	}
	if err := removeIfThere(followLink(path)); err != nil {
		return false, err
	}
	// Only our own folder, and only when it is empty. os.Remove would delete a link to a folder too.
	dir := filepath.Join(m.HomeDir, ".copilot")
	if info, err := os.Lstat(dir); err == nil && info.IsDir() && filepath.Dir(path) == dir {
		_ = os.Remove(dir)
	}
	return hadOurs, nil
}

// CopilotCLICommand returns the command that starts the Copilot CLI with one of our models. It prefers
// an explicitly supplied or cached default model ID when available, otherwise the first shell-safe entry.
// It is empty when the CLI does not have our models.
func (m *ConfigManager) CopilotCLICommand(preferredModelID ...string) (string, error) {
	path := m.copilotProvidersPath()
	text, err := readTextFile(path)
	if err != nil {
		return "", err
	}
	current, err := parseCopilotProviders(text)
	if err != nil {
		return "", fmt.Errorf("%s: %w", path, err)
	}
	if current.hasForeignProvider() {
		return "", fmt.Errorf("%s has another provider called %s", path, copilotProviderName)
	}
	var ids []string
	for _, model := range current.models {
		if id := textField(model, "id"); isOurModel(model) && shellSafeModelIDRE.MatchString(id) {
			ids = append(ids, id)
		}
	}
	state, stateErr := m.loadCopilotCLIState()
	if len(ids) > 0 {
		preferred := ""
		if len(preferredModelID) > 0 {
			preferred = normalizeCopilotDefaultModelID(preferredModelID[0])
		}
		if preferred == "" && stateErr == nil && state != nil {
			preferred = normalizeCopilotDefaultModelID(state.DefaultModelID)
		}
		if preferred != "" && slices.Contains(ids, preferred) {
			return "copilot --model " + copilotProviderName + "/" + preferred, nil
		}
		return "copilot --model " + copilotProviderName + "/" + ids[0], nil
	}
	if stateErr == nil && state != nil && state.ProvidersPath != path {
		return "", fmt.Errorf("they are in %s, but here the CLI reads %s", state.ProvidersPath, path)
	}
	return "", nil
}

// describeCopilotCLI is the line about the Copilot CLI in status and doctor.
func describeCopilotCLI(command string, err error) string {
	switch {
	case err != nil:
		return fmt.Sprintf("no company models (%v)", err)
	case command == "":
		return "no company models (the running service adds them if your admin allows Copilot)"
	default:
		return "has the company models, start it with: " + command
	}
}

func (m *ConfigManager) loadCopilotCLIState() (*copilotCLIState, error) {
	text, err := readTextFile(m.CopilotCLIStatePath())
	if err != nil || text == nil {
		return nil, err
	}
	var state copilotCLIState
	if json.Unmarshal([]byte(*text), &state) != nil || !filepath.IsAbs(state.ProvidersPath) {
		return nil, nil
	}
	return &state, nil
}

// copilotProviders is the content of providers.json. What is not ours keeps its place and its exact text.
type copilotProviders struct {
	keys      []string
	others    map[string]json.RawMessage
	providers []json.RawMessage
	models    []json.RawMessage
}

// parseCopilotProviders reads the user's file. It returns an error when we must not touch the file.
func parseCopilotProviders(text *string) (*copilotProviders, error) {
	raw := []byte("{}")
	if text != nil && strings.TrimSpace(*text) != "" {
		raw = []byte(*text)
	}
	// The state file cannot give broken UTF-8 back as it was
	if !json.Valid(raw) || !utf8.Valid(raw) {
		return nil, errors.New("this is not valid JSON")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if start, _ := decoder.Token(); start != json.Delim('{') {
		return nil, errors.New("this is not a JSON object")
	}
	p := &copilotProviders{
		others:    map[string]json.RawMessage{},
		providers: []json.RawMessage{},
		models:    []json.RawMessage{},
	}
	for decoder.More() {
		token, _ := decoder.Token()
		key, _ := token.(string)
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		p.addKey(key)
		var err error
		switch key {
		case "providers":
			p.providers, err = readList(value)
		case "models":
			p.models, err = readList(value)
		default:
			p.others[key] = value
		}
		if err != nil {
			return nil, fmt.Errorf("%s is not a list", key)
		}
	}
	p.addKey("providers")
	p.addKey("models")
	return p, nil
}

func (p *copilotProviders) addKey(key string) {
	if !slices.Contains(p.keys, key) {
		p.keys = append(p.keys, key)
	}
}

// readList takes null for an empty list, like the CLI does.
func readList(value json.RawMessage) ([]json.RawMessage, error) {
	var list []json.RawMessage
	err := json.Unmarshal(value, &list)
	return append([]json.RawMessage{}, list...), err
}

func (p *copilotProviders) render() []byte {
	var raw, pretty bytes.Buffer
	raw.WriteByte('{')
	for i, key := range p.keys {
		if i > 0 {
			raw.WriteByte(',')
		}
		raw.Write(plainJSON(key))
		raw.WriteByte(':')
		switch key {
		case "providers":
			raw.Write(plainJSON(p.providers))
		case "models":
			raw.Write(plainJSON(p.models))
		default:
			raw.Write(p.others[key])
		}
	}
	raw.WriteByte('}')
	_ = json.Indent(&pretty, raw.Bytes(), "", "  ")
	pretty.WriteByte('\n')
	return pretty.Bytes()
}

func (p *copilotProviders) equals(other *copilotProviders) bool {
	var a, b any
	_ = json.Unmarshal(p.render(), &a)
	_ = json.Unmarshal(other.render(), &b)
	return reflect.DeepEqual(a, b)
}

// textOrNil is nil when nothing is left that a user could miss.
func (p *copilotProviders) textOrNil() *string {
	if len(p.others)+len(p.providers)+len(p.models) == 0 {
		return nil
	}
	text := string(p.render())
	return &text
}

// withoutOurs returns a copy without our entry, and whether there was one.
func (p *copilotProviders) withoutOurs() (*copilotProviders, bool) {
	rest := *p
	rest.providers = slices.DeleteFunc(slices.Clone(p.providers), isOurProvider)
	// The models of somebody else's provider are not ours, whatever its name is
	if !p.hasForeignProvider() {
		rest.models = slices.DeleteFunc(slices.Clone(p.models), isOurModel)
	}
	hadOurs := len(rest.providers) < len(p.providers) || len(rest.models) < len(p.models)
	return &rest, hadOurs
}

func (p *copilotProviders) hasForeignProvider() bool {
	return slices.ContainsFunc(p.providers, func(provider json.RawMessage) bool {
		return textField(provider, "name") == copilotProviderName && !isOurProvider(provider)
	})
}

// isOurProvider looks at the header too, because a user could pick the same name.
func isOurProvider(provider json.RawMessage) bool {
	var fields map[string]any
	_ = json.Unmarshal(provider, &fields)
	headers, _ := fields["headers"].(map[string]any)
	return fields["name"] == copilotProviderName && headers[AttributionClientSurfaceHeader] == copilotCLISurface
}

func isOurModel(model json.RawMessage) bool {
	return textField(model, "provider") == copilotProviderName
}

// textField does not use a struct, because Go would also accept "Name" for "name".
func textField(entry json.RawMessage, name string) string {
	var fields map[string]any
	_ = json.Unmarshal(entry, &fields)
	text, _ := fields[name].(string)
	return text
}

// plainJSON is json.Marshal without \u0026 for an ampersand in a path.
func plainJSON(value any) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(value)
	return bytes.TrimSpace(out.Bytes())
}

// readTextFile returns nil when there is no file.
func readTextFile(path string) (*string, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	text := string(raw)
	return &text, nil
}

func removeIfThere(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// writeCopilotProviders keeps the modes of the file and its folder. It writes through a link, for people who keep
// their settings in another folder.
func writeCopilotProviders(path string, content []byte) error {
	target := followLink(path)
	fileMode, dirMode := os.FileMode(0o600), os.FileMode(0o700)
	if info, err := os.Stat(target); err == nil {
		fileMode = info.Mode().Perm()
	}
	if info, err := os.Stat(filepath.Dir(target)); err == nil {
		dirMode = info.Mode()
	}
	return writeFileAtomic(target, content, fileMode, dirMode)
}

// followLink returns the file that a link points to, even when that file is not there yet.
func followLink(path string) string {
	target, err := filepath.EvalSymlinks(path)
	if err == nil {
		return target
	}
	link, linkErr := os.Readlink(path)
	if linkErr != nil || !errors.Is(err, os.ErrNotExist) {
		return path
	}
	if !filepath.IsAbs(link) {
		dir, dirErr := filepath.EvalSymlinks(filepath.Dir(path))
		if dirErr != nil {
			return path
		}
		link = filepath.Join(dir, link)
	}
	return followLink(link)
}

// fetchCopilotCLIModels asks the Gateway for the models that the Copilot CLI may use. There are none when an
// admin has turned Copilot off.
func fetchCopilotCLIModels(ctx context.Context, tokens *TokenManager, httpClient *http.Client) ([]copilotModel, error) {
	_, _, gatewayURL, _, _ := tokens.SnapshotMetadata()
	endpoint := strings.TrimRight(strings.TrimSpace(gatewayURL), "/") + "/v1/models"
	surface := map[string]string{AttributionClientSurfaceHeader: copilotCLISurface}
	status, headers, body, err := getWithDeviceToken(ctx, tokens, httpClient, nil, endpoint, "", surface)
	if err != nil {
		return nil, err
	}
	if status == http.StatusForbidden && readGatewayRefusal(status, headers, body).is("COPILOT_DISABLED") {
		return nil, nil
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", status, endpoint)
	}
	return parseCopilotModels(body)
}

// parseCopilotModels needs a real list. The sign-in page of a guest network also answers with 200, and that does
// not mean "no models".
func parseCopilotModels(body []byte) ([]copilotModel, error) {
	var answer struct {
		Data []any `json:"data"`
	}
	if err := json.Unmarshal(body, &answer); err != nil || answer.Data == nil {
		return nil, errors.New("the answer is not a list of models")
	}
	var models []copilotModel
	for _, item := range answer.Data {
		entry, _ := item.(map[string]any)
		if model, ok := readCopilotModel(entry); ok {
			models = append(models, model)
		}
	}
	return models, nil
}

// readCopilotModel skips models without tools, because the CLI cannot work with them.
func readCopilotModel(entry map[string]any) (copilotModel, bool) {
	id := firstText(entry["id"])
	if id == "" || entry["supports_tools"] == false {
		return copilotModel{}, false
	}
	contextTokens := positiveInt(entry["context_window"], defaultContextTokens)
	outputTokens := min(positiveInt(entry["max_output_tokens"], defaultOutputTokens), contextTokens/2)
	var levels []string
	sent, _ := entry["effort_levels"].([]any)
	for _, level := range sent {
		if name, _ := level.(string); effortLabels[name] != "" {
			levels = append(levels, name)
		}
	}
	if len(levels) < 2 {
		levels = nil
	}
	return copilotModel{
		ID:                     id,
		ModelID:                copilotModelAlias(id),
		Name:                   firstText(entry["display_name"], id),
		Provider:               copilotProviderName,
		MaxPromptTokens:        contextTokens - outputTokens,
		MaxContextWindowTokens: contextTokens,
		Capabilities: copilotCapabilities{Supports: copilotSupports{
			Vision:          entry["supports_images"] == true,
			ToolCalls:       true,
			ReasoningEffort: levels,
		}},
	}, true
}

func positiveInt(value any, fallback int64) int64 {
	number, ok := value.(float64)
	if !ok || number < 1 || number > 1<<53 || number != math.Trunc(number) {
		return fallback
	}
	return int64(number)
}

// copilotCLISync keeps the models in the Copilot CLI up to date while the service runs.
type copilotCLISync struct {
	cfgMgr     *ConfigManager
	tokens     *TokenManager
	httpClient *http.Client
	port       int
	interval   time.Duration
	log        io.Writer
	reported   string
	onTick     func()
}

// start returns a function that stops the updates and waits until the last one is over.
func (s *copilotCLISync) start(ctx context.Context) (stop func()) {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			s.update(ctx)
			if sleepWithContext(ctx, s.interval) != nil {
				return
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}

func (s *copilotCLISync) update(ctx context.Context) {
	if s.onTick != nil {
		s.onTick()
	}
	if !s.isSignedIn() {
		return
	}
	listCtx, cancel := context.WithTimeout(ctx, copilotCLIListTimeout)
	defer cancel()
	models, err := fetchCopilotCLIModels(listCtx, s.tokens, s.httpClient)
	if err != nil {
		if ctx.Err() == nil {
			s.report("could not read the model list", err)
		}
		return
	}
	// Somebody may have signed out while the request was running
	if !s.isSignedIn() {
		return
	}
	_, _, _, localSecret, _ := s.tokens.SnapshotMetadata()
	var updateErr error
	if settings := s.tokens.CopilotSettingsSnapshot(); settings != nil {
		defaultID := ""
		if settings.DefaultModelID != nil {
			defaultID = strings.TrimSpace(*settings.DefaultModelID)
		}
		_, updateErr = s.cfgMgr.AddCopilotCLIWithDefault(s.port, localSecret, models, defaultID)
	} else {
		_, updateErr = s.cfgMgr.AddCopilotCLI(s.port, localSecret, models)
	}
	if updateErr != nil {
		s.report("could not update the models", updateErr)
		return
	}
	s.reported = ""
}

// isSignedIn is false after a revert, a sign-out or a switch to the extension. This service may still be running
// then, but the files are not ours any more.
func (s *copilotCLISync) isSignedIn() bool {
	return isDaemonSessionOwner(s.cfgMgr, s.tokens)
}

// report writes a problem to the log once, not again every few minutes.
func (s *copilotCLISync) report(problem string, err error) {
	if s.reported == problem {
		return
	}
	s.reported = problem
	fmt.Fprintf(s.log, "[WARN] GitHub Copilot CLI: %s: %v\n", problem, err)
}
