package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strings"
	"time"
)

const (
	BrokerTokenPrefix      = "agy_bt_"
	DPoPClockSkewSeconds   = 120
	p256CoordinateByteSize = 32
)

// EcP256PublicJwk matches the shared Control Plane / Gateway P-256 public JWK contract.
type EcP256PublicJwk struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// canonicalP256Jwk enforces exact RFC 7638 lexicographical key order with zero whitespace:
// {"crv":"P-256","kty":"EC","x":"<x>","y":"<y>"}
type canonicalP256Jwk struct {
	Crv string `json:"crv"`
	Kty string `json:"kty"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type dpopProtectedHeader struct {
	Typ string          `json:"typ"`
	Alg string          `json:"alg"`
	JWK EcP256PublicJwk `json:"jwk"`
}

type dpopPayload struct {
	JTI string `json:"jti"`
	HTM string `json:"htm"`
	HTU string `json:"htu"`
	IAT int64  `json:"iat"`
	ATH string `json:"ath,omitempty"`
}

// VerifiedDPoP holds decoded, cryptographically verified DPoP claims.
type VerifiedDPoP struct {
	JTI           string
	HTM           string
	HTU           string
	IAT           int64
	ATH           string
	JWK           EcP256PublicJwk
	JWKThumbprint string
}

// GenerateP256KeyPair creates a fresh ECDSA P-256 device keypair for ES256 DPoP proofs.
func GenerateP256KeyPair() (*ecdsa.PrivateKey, error) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate P-256 keypair: %w", err)
	}
	return priv, nil
}

// EncodePrivateKeyPKCS8Base64 serializes a P-256 private key to base64-encoded PKCS#8 DER.
func EncodePrivateKeyPKCS8Base64(priv *ecdsa.PrivateKey) (string, error) {
	if priv == nil {
		return "", errors.New("nil private key")
	}
	if priv.Curve != elliptic.P256() {
		return "", errors.New("private key must use curve P-256")
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return "", fmt.Errorf("marshal PKCS#8 private key: %w", err)
	}
	return base64.StdEncoding.EncodeToString(der), nil
}

// ParsePrivateKeyPKCS8 parses a P-256 private key from base64 PKCS#8 DER or PEM encoding.
func ParsePrivateKeyPKCS8(raw string) (*ecdsa.PrivateKey, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty private key")
	}
	var der []byte
	if block, _ := pem.Decode([]byte(trimmed)); block != nil {
		der = block.Bytes
	} else {
		var err error
		der, err = base64.StdEncoding.DecodeString(trimmed)
		if err != nil {
			der, err = base64.RawURLEncoding.DecodeString(trimmed)
			if err != nil {
				return nil, fmt.Errorf("decode private key bytes: %w", err)
			}
		}
	}

	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		if ecKey, ecErr := x509.ParseECPrivateKey(der); ecErr == nil {
			parsed = ecKey
		} else {
			return nil, fmt.Errorf("parse PKCS#8 private key: %w", err)
		}
	}

	ecKey, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("key is not an ECDSA private key")
	}
	if ecKey.Curve != elliptic.P256() {
		return nil, errors.New("ECDSA key must use curve P-256")
	}
	return ecKey, nil
}

// PublicJWKFromKey exports the P-256 public key as an unpadded base64url JWK with 32-byte coordinates.
func PublicJWKFromKey(pub *ecdsa.PublicKey) (EcP256PublicJwk, error) {
	if pub == nil || pub.Curve != elliptic.P256() || pub.X == nil || pub.Y == nil {
		return EcP256PublicJwk{}, errors.New("invalid P-256 public key")
	}
	var xBuf, yBuf [p256CoordinateByteSize]byte
	pub.X.FillBytes(xBuf[:])
	pub.Y.FillBytes(yBuf[:])
	return EcP256PublicJwk{
		Kty: "EC",
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(xBuf[:]),
		Y:   base64.RawURLEncoding.EncodeToString(yBuf[:]),
	}, nil
}

// ValidateP256PublicJwk validates curve parameters, 32-byte unpadded base64url coordinates, and point membership.
func ValidateP256PublicJwk(jwk EcP256PublicJwk) (*ecdsa.PublicKey, error) {
	if jwk.Kty != "EC" || jwk.Crv != "P-256" {
		return nil, errors.New("JWK must have kty=EC and crv=P-256")
	}
	if strings.Contains(jwk.X, "=") || strings.Contains(jwk.Y, "=") {
		return nil, errors.New("JWK coordinates must be unpadded base64url")
	}
	xBytes, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil || len(xBytes) != p256CoordinateByteSize {
		return nil, errors.New("JWK x coordinate must decode to exactly 32 bytes")
	}
	yBytes, err := base64.RawURLEncoding.DecodeString(jwk.Y)
	if err != nil || len(yBytes) != p256CoordinateByteSize {
		return nil, errors.New("JWK y coordinate must decode to exactly 32 bytes")
	}

	x := new(big.Int).SetBytes(xBytes)
	y := new(big.Int).SetBytes(yBytes)
	curve := elliptic.P256()
	if !curve.IsOnCurve(x, y) {
		return nil, errors.New("JWK coordinates are not on curve P-256")
	}
	return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}, nil
}

// ComputeJWKThumbprint returns the RFC 7638 SHA-256 base64url thumbprint of a P-256 public JWK:
// base64url(SHA-256('{"crv":"P-256","kty":"EC","x":"<x>","y":"<y>"}'))
func ComputeJWKThumbprint(jwk EcP256PublicJwk) (string, error) {
	if _, err := ValidateP256PublicJwk(jwk); err != nil {
		return "", err
	}
	canonical, err := json.Marshal(canonicalP256Jwk{
		Crv: jwk.Crv,
		Kty: jwk.Kty,
		X:   jwk.X,
		Y:   jwk.Y,
	})
	if err != nil {
		return "", fmt.Errorf("marshal canonical JWK: %w", err)
	}
	digest := sha256.Sum256(canonical)
	return base64.RawURLEncoding.EncodeToString(digest[:]), nil
}

// ComputeAccessTokenHash returns the RFC 9449 `ath` claim:
// base64url(SHA-256(full "agy_bt_..." access token)).
func ComputeAccessTokenHash(accessToken string) string {
	digest := sha256.Sum256([]byte(accessToken))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

// GenerateRandomBase64URL returns cryptographically random unpadded base64url bytes.
func GenerateRandomBase64URL(byteLen int) (string, error) {
	if byteLen <= 0 {
		return "", errors.New("byteLen must be positive")
	}
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("read random bytes: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// GeneratePKCE produces an RFC 7636 S256 verifier (64 chars) and challenge (43 chars).
func GeneratePKCE() (verifier, challenge string, err error) {
	verifier, err = GenerateRandomBase64URL(48)
	if err != nil {
		return "", "", err
	}
	digest := sha256.Sum256([]byte(verifier))
	challenge = base64.RawURLEncoding.EncodeToString(digest[:])
	return verifier, challenge, nil
}

// NormalizeHTU strips query and fragment per RFC 9449 Section 4.2, returning scheme://host/path.
func NormalizeHTU(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", errors.New("empty htu URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("parse htu URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if (scheme != "http" && scheme != "https") || u.Host == "" {
		return "", fmt.Errorf("htu must be an http(s) URL with host: %q", rawURL)
	}
	u.Scheme = scheme
	u.User = nil
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	u.RawFragment = ""
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String(), nil
}

// SignDPoPProof constructs and signs a compact RFC 9449 ES256 DPoP JWT.
// When accessToken is non-empty (e.g. "agy_bt_..."), the `ath` claim is included.
// On /device/complete, /device/complete-bootstrap, /token, and /revoke, pass accessToken="".
func SignDPoPProof(priv *ecdsa.PrivateKey, method, rawURL, accessToken string, now time.Time) (string, error) {
	if priv == nil || priv.Curve != elliptic.P256() {
		return "", errors.New("DPoP signer requires a valid P-256 private key")
	}
	htm := strings.ToUpper(strings.TrimSpace(method))
	if htm == "" {
		return "", errors.New("HTTP method must not be empty")
	}
	htu, err := NormalizeHTU(rawURL)
	if err != nil {
		return "", err
	}
	jwk, err := PublicJWKFromKey(&priv.PublicKey)
	if err != nil {
		return "", err
	}
	jti, err := GenerateRandomBase64URL(24)
	if err != nil {
		return "", err
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}

	hdrBytes, err := json.Marshal(dpopProtectedHeader{
		Typ: "dpop+jwt",
		Alg: "ES256",
		JWK: jwk,
	})
	if err != nil {
		return "", fmt.Errorf("marshal DPoP header: %w", err)
	}

	payload := dpopPayload{
		JTI: jti,
		HTM: htm,
		HTU: htu,
		IAT: now.Unix(),
	}
	if accessToken != "" {
		payload.ATH = ComputeAccessTokenHash(accessToken)
	}
	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal DPoP payload: %w", err)
	}

	signingInput := base64.RawURLEncoding.EncodeToString(hdrBytes) + "." +
		base64.RawURLEncoding.EncodeToString(payloadBytes)

	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, priv, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign ES256 DPoP proof: %w", err)
	}

	// RFC 7515 Section 3.4: ES256 signature is the 64-byte raw concatenation of big-endian R || S.
	var rawSig [64]byte
	r.FillBytes(rawSig[:32])
	s.FillBytes(rawSig[32:])

	return signingInput + "." + base64.RawURLEncoding.EncodeToString(rawSig[:]), nil
}

// VerifyDPoPProof verifies a compact ES256 DPoP JWT against expected method, URL,
// optional JWK thumbprint, optional bearer access token, and clock skew window (±120s).
func VerifyDPoPProof(
	compactJWT string,
	expectedMethod string,
	expectedURL string,
	expectedThumbprint string,
	expectedAccessToken string,
	now time.Time,
) (*VerifiedDPoP, error) {
	parts := strings.Split(strings.TrimSpace(compactJWT), ".")
	if len(parts) != 3 {
		return nil, errors.New("malformed DPoP JWT")
	}

	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, fmt.Errorf("decode DPoP header: %w", err)
	}
	var rawHeader map[string]json.RawMessage
	if err := json.Unmarshal(hdrBytes, &rawHeader); err != nil {
		return nil, fmt.Errorf("parse DPoP header: %w", err)
	}
	var hdr dpopProtectedHeader
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return nil, fmt.Errorf("parse DPoP header fields: %w", err)
	}
	if !strings.EqualFold(hdr.Typ, "dpop+jwt") {
		return nil, fmt.Errorf("invalid DPoP typ: %q", hdr.Typ)
	}
	if hdr.Alg != "ES256" {
		return nil, fmt.Errorf("invalid DPoP alg: %q", hdr.Alg)
	}
	// Reject private key parameter "d" if embedded in header JWK.
	if rawJwk, ok := rawHeader["jwk"]; ok {
		var jwkMap map[string]any
		if err := json.Unmarshal(rawJwk, &jwkMap); err == nil {
			if _, hasD := jwkMap["d"]; hasD {
				return nil, errors.New("private key parameter d is forbidden in DPoP JWK")
			}
		}
	}

	pubKey, err := ValidateP256PublicJwk(hdr.JWK)
	if err != nil {
		return nil, err
	}
	thumbprint, err := ComputeJWKThumbprint(hdr.JWK)
	if err != nil {
		return nil, err
	}
	if expectedThumbprint != "" && subtle.ConstantTimeCompare([]byte(thumbprint), []byte(expectedThumbprint)) != 1 {
		return nil, errors.New("DPoP JWK thumbprint mismatch")
	}

	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sigBytes) != 64 {
		return nil, errors.New("invalid ES256 signature length")
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(pubKey, digest[:], r, s) {
		return nil, errors.New("invalid ES256 DPoP signature")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, fmt.Errorf("decode DPoP payload: %w", err)
	}
	var payload dpopPayload
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return nil, fmt.Errorf("parse DPoP payload: %w", err)
	}
	if strings.TrimSpace(payload.JTI) == "" || len(payload.JTI) > 256 {
		return nil, errors.New("invalid DPoP jti")
	}
	if strings.ToUpper(strings.TrimSpace(payload.HTM)) != strings.ToUpper(strings.TrimSpace(expectedMethod)) {
		return nil, fmt.Errorf("DPoP htm %q does not match %q", payload.HTM, expectedMethod)
	}
	if strings.ContainsAny(payload.HTU, "?#") {
		return nil, errors.New("DPoP htu must not contain query or fragment")
	}
	expectedNorm, err := NormalizeHTU(expectedURL)
	if err != nil {
		return nil, err
	}
	if payload.HTU != expectedNorm {
		return nil, fmt.Errorf("DPoP htu %q does not match %q", payload.HTU, expectedNorm)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	skew := now.Unix() - payload.IAT
	if skew < -DPoPClockSkewSeconds || skew > DPoPClockSkewSeconds {
		return nil, fmt.Errorf("DPoP iat %d outside allowed clock skew", payload.IAT)
	}
	if expectedAccessToken != "" {
		expectedATH := ComputeAccessTokenHash(expectedAccessToken)
		if subtle.ConstantTimeCompare([]byte(payload.ATH), []byte(expectedATH)) != 1 {
			return nil, errors.New("DPoP ath mismatch")
		}
	}

	return &VerifiedDPoP{
		JTI:           payload.JTI,
		HTM:           payload.HTM,
		HTU:           payload.HTU,
		IAT:           payload.IAT,
		ATH:           payload.ATH,
		JWK:           hdr.JWK,
		JWKThumbprint: thumbprint,
	}, nil
}

// ParseBrokerTokenExpiry extracts the `exp` Unix timestamp from an `agy_bt_<jwt>` token payload.
func ParseBrokerTokenExpiry(token string) (time.Time, error) {
	if !strings.HasPrefix(token, BrokerTokenPrefix) {
		return time.Time{}, errors.New("broker token must start with agy_bt_")
	}
	compact := strings.TrimPrefix(token, BrokerTokenPrefix)
	parts := strings.Split(compact, ".")
	if len(parts) != 3 {
		return time.Time{}, errors.New("malformed broker JWT")
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return time.Time{}, fmt.Errorf("decode broker JWT payload: %w", err)
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return time.Time{}, fmt.Errorf("parse broker JWT claims: %w", err)
	}
	if claims.Exp <= 0 {
		return time.Time{}, errors.New("broker JWT missing exp claim")
	}
	return time.Unix(claims.Exp, 0).UTC(), nil
}
