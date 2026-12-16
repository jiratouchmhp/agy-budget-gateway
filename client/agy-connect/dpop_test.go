package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestP256KeyPairAndPKCS8RoundTrip(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair failed: %v", err)
	}

	encoded, err := EncodePrivateKeyPKCS8Base64(priv)
	if err != nil {
		t.Fatalf("EncodePrivateKeyPKCS8Base64 failed: %v", err)
	}
	parsed, err := ParsePrivateKeyPKCS8(encoded)
	if err != nil {
		t.Fatalf("ParsePrivateKeyPKCS8 failed: %v", err)
	}

	if parsed.D.Cmp(priv.D) != 0 || parsed.X.Cmp(priv.X) != 0 || parsed.Y.Cmp(priv.Y) != 0 {
		t.Fatal("round-tripped private key does not match original")
	}

	jwk, err := PublicJWKFromKey(&parsed.PublicKey)
	if err != nil {
		t.Fatalf("PublicJWKFromKey failed: %v", err)
	}
	if jwk.Kty != "EC" || jwk.Crv != "P-256" {
		t.Fatalf("unexpected JWK kty/crv: %+v", jwk)
	}
	if strings.Contains(jwk.X, "=") || strings.Contains(jwk.Y, "=") {
		t.Fatalf("JWK coordinates must be unpadded base64url: %+v", jwk)
	}
	xBytes, _ := base64.RawURLEncoding.DecodeString(jwk.X)
	yBytes, _ := base64.RawURLEncoding.DecodeString(jwk.Y)
	if len(xBytes) != 32 || len(yBytes) != 32 {
		t.Fatalf("expected 32-byte coordinates, got x=%d y=%d", len(xBytes), len(yBytes))
	}
}

func TestPublicJWKZeroPadsLeadingZeroBytes(t *testing.T) {
	// Construct a mock point with small X/Y (< 256 bits) to verify FillBytes pads to 32 bytes.
	pub := &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     big.NewInt(1),
		Y:     big.NewInt(2),
	}
	jwk, err := PublicJWKFromKey(pub)
	if err != nil {
		t.Fatalf("PublicJWKFromKey failed: %v", err)
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil || len(xBytes) != 32 {
		t.Fatalf("expected 32-byte zero-padded x, got len=%d err=%v", len(xBytes), err)
	}
	if xBytes[0] != 0 || xBytes[31] != 1 {
		t.Fatalf("unexpected x bytes: first=%d last=%d", xBytes[0], xBytes[31])
	}
}

func TestRFC7638ThumbprintMatchesCanonicalJSON(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	jwk, err := PublicJWKFromKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("PublicJWKFromKey: %v", err)
	}

	got, err := ComputeJWKThumbprint(jwk)
	if err != nil {
		t.Fatalf("ComputeJWKThumbprint: %v", err)
	}

	// Wire contract exact canonical string: {"crv":"P-256","kty":"EC","x":"<x>","y":"<y>"}
	expectedCanonical := `{"crv":"P-256","kty":"EC","x":"` + jwk.X + `","y":"` + jwk.Y + `"}`
	sum := sha256.Sum256([]byte(expectedCanonical))
	want := base64.RawURLEncoding.EncodeToString(sum[:])

	if got != want {
		t.Fatalf("thumbprint mismatch:\n got: %s\nwant: %s", got, want)
	}
}

func TestPKCES256(t *testing.T) {
	verifier, challenge, err := GeneratePKCE()
	if err != nil {
		t.Fatalf("GeneratePKCE: %v", err)
	}
	if len(verifier) < 43 || len(verifier) > 128 {
		t.Fatalf("unexpected verifier length %d", len(verifier))
	}
	if len(challenge) != 43 {
		t.Fatalf("expected 43-char S256 challenge, got %d", len(challenge))
	}
	sum := sha256.Sum256([]byte(verifier))
	expectedChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
	if challenge != expectedChallenge {
		t.Fatalf("PKCE challenge mismatch: got %q want %q", challenge, expectedChallenge)
	}
}

func TestSignAndVerifyDPoPProof_WithAndWithoutATH(t *testing.T) {
	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	jwk, _ := PublicJWKFromKey(&priv.PublicKey)
	jkt, _ := ComputeJWKThumbprint(jwk)
	now := time.Unix(1760000000, 0).UTC()

	// Case 1: /token (ath MUST be omitted)
	tokenURL := "https://gw.example.com/agy-broker/token"
	proofNoAth, err := SignDPoPProof(priv, "post", tokenURL+"?ignored=1#frag", "", now)
	if err != nil {
		t.Fatalf("SignDPoPProof without ath: %v", err)
	}
	verified, err := VerifyDPoPProof(proofNoAth, "POST", tokenURL, jkt, "", now)
	if err != nil {
		t.Fatalf("VerifyDPoPProof without ath: %v", err)
	}
	if verified.ATH != "" {
		t.Fatalf("expected empty ath on /token proof, got %q", verified.ATH)
	}
	if verified.HTU != tokenURL {
		t.Fatalf("expected normalized htu %q, got %q", tokenURL, verified.HTU)
	}
	// Verify raw JSON payload truly omits "ath" key
	parts := strings.Split(proofNoAth, ".")
	rawPayload, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var payloadMap map[string]any
	if err := json.Unmarshal(rawPayload, &payloadMap); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if _, hasAth := payloadMap["ath"]; hasAth {
		t.Fatalf("expected ath key to be omitted on /token proof, payload=%s", string(rawPayload))
	}

	// Case 2: Gateway inference request with agy_bt_ bearer token (ath MUST equal base64url(sha256(full token)))
	accessToken := "agy_bt_eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig"
	inferURL := "https://gw.example.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent"
	proofWithAth, err := SignDPoPProof(priv, "POST", inferURL+"?alt=sse", accessToken, now)
	if err != nil {
		t.Fatalf("SignDPoPProof with ath: %v", err)
	}
	verified2, err := VerifyDPoPProof(proofWithAth, "POST", inferURL, jkt, accessToken, now.Add(30*time.Second))
	if err != nil {
		t.Fatalf("VerifyDPoPProof with ath: %v", err)
	}
	wantAth := ComputeAccessTokenHash(accessToken)
	if verified2.ATH != wantAth {
		t.Fatalf("ath mismatch: got %q want %q", verified2.ATH, wantAth)
	}

	// Negative checks
	if _, err := VerifyDPoPProof(proofWithAth, "GET", inferURL, jkt, accessToken, now); err == nil {
		t.Fatal("expected htm mismatch error")
	}
	if _, err := VerifyDPoPProof(proofWithAth, "POST", "https://gw.example.com/v1beta/other", jkt, accessToken, now); err == nil {
		t.Fatal("expected htu mismatch error")
	}
	if _, err := VerifyDPoPProof(proofWithAth, "POST", inferURL, "wrong-thumbprint", accessToken, now); err == nil {
		t.Fatal("expected thumbprint mismatch error")
	}
	if _, err := VerifyDPoPProof(proofWithAth, "POST", inferURL, jkt, "agy_bt_other", now); err == nil {
		t.Fatal("expected ath mismatch error")
	}
	if _, err := VerifyDPoPProof(proofWithAth, "POST", inferURL, jkt, accessToken, now.Add(121*time.Second)); err == nil {
		t.Fatal("expected clock skew error for iat > 120s old")
	}
	// Tampered signature
	tampered := parts[0] + "." + parts[1] + "." + strings.Repeat("A", 86)
	if _, err := VerifyDPoPProof(tampered, "POST", tokenURL, jkt, "", now); err == nil {
		t.Fatal("expected signature failure on tampered DPoP")
	}
}

func TestParseBrokerTokenExpiry(t *testing.T) {
	expUnix := int64(1760000900)
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"ES256","typ":"at+jwt","kid":"k1"}`))
	pay := base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1760000900,"sub":"u1"}`))
	tok := "agy_bt_" + hdr + "." + pay + ".sig"

	got, err := ParseBrokerTokenExpiry(tok)
	if err != nil {
		t.Fatalf("ParseBrokerTokenExpiry: %v", err)
	}
	if got.Unix() != expUnix {
		t.Fatalf("expected exp=%d, got %d", expUnix, got.Unix())
	}
	if _, err := ParseBrokerTokenExpiry("sk-invalid"); err == nil {
		t.Fatal("expected error for non-agy_bt_ token")
	}
}

func TestEncryptedFileStoreRoundTripAndTamperProtection(t *testing.T) {
	tmpHome := t.TempDir()
	store := &EncryptedFileStore{
		FilePath:  filepath.Join(tmpHome, ".config", "antigravity", "credentials.enc"),
		MachineID: "test-machine-id-0123456789abcdef",
	}

	if _, err := store.Load(); err != ErrCredentialsNotFound {
		t.Fatalf("expected ErrCredentialsNotFound initially, got %v", err)
	}

	priv, err := GenerateP256KeyPair()
	if err != nil {
		t.Fatalf("GenerateP256KeyPair: %v", err)
	}
	pkcs8, _ := EncodePrivateKeyPKCS8Base64(priv)
	orig := &StoredCredentials{
		DevicePrivateKeyPKCS8: pkcs8,
		DeviceID:              "dev-12345",
		RefreshToken:          "rt_super_secret_rotating_token",
		BrokerURL:             "https://gw.example.com/agy-broker",
		GatewayURL:            "https://gw.example.com",
		UserEmail:             "dev@example.com",
		LocalSecret:           "local_secret_xyz",
		Port:                  8787,
	}

	if err := store.Save(orig); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	info, err := os.Stat(store.FilePath)
	if err != nil {
		t.Fatalf("Stat encrypted file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions on credentials.enc, got %o", info.Mode().Perm())
	}

	// Ensure plaintext secrets are NOT written in cleartext on disk.
	rawDisk, err := os.ReadFile(store.FilePath)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if strings.Contains(string(rawDisk), orig.RefreshToken) || strings.Contains(string(rawDisk), orig.LocalSecret) {
		t.Fatal("encrypted file leaked plaintext secrets!")
	}

	loaded, err := store.Load()
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if loaded.DeviceID != orig.DeviceID || loaded.RefreshToken != orig.RefreshToken || loaded.LocalSecret != orig.LocalSecret {
		t.Fatalf("loaded credentials mismatch: %+v", loaded)
	}

	// Different machine-id must fail decryption.
	wrongMachine := &EncryptedFileStore{
		FilePath:  store.FilePath,
		MachineID: "different-machine-id",
	}
	if _, err := wrongMachine.Load(); err == nil {
		t.Fatal("expected decryption failure with wrong machine-id")
	}

	// Tampering with ciphertext must fail GCM authentication.
	var env encryptedEnvelope
	_ = json.Unmarshal(rawDisk, &env)
	ct, _ := base64.StdEncoding.DecodeString(env.Ciphertext)
	ct[0] ^= 0xFF
	env.Ciphertext = base64.StdEncoding.EncodeToString(ct)
	tampered, _ := json.Marshal(env)
	_ = os.WriteFile(store.FilePath, tampered, 0o600)
	if _, err := store.Load(); err == nil {
		t.Fatal("expected AES-GCM authentication failure on tampered ciphertext")
	}

	if err := store.Delete(); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if _, err := store.Load(); err != ErrCredentialsNotFound {
		t.Fatalf("expected ErrCredentialsNotFound after Delete, got %v", err)
	}
}
