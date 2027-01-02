# Homebrew Formula template for agy-connect
# Release CI replaces __VERSION__, __DOWNLOAD_BASE_URL__, and __SHA256_*__ placeholders.
class AgyConnect < Formula
  desc "Zero-key-exposure local DPoP broker and agy-connect:// handler for AI Enterprise Gateway"
  homepage "__DOWNLOAD_BASE_URL__"
  version "__VERSION__"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "__DOWNLOAD_BASE_URL__/agy-connect-darwin-arm64"
      sha256 "__SHA256_DARWIN_ARM64__"
    end

    on_intel do
      url "__DOWNLOAD_BASE_URL__/agy-connect-darwin-amd64"
      sha256 "__SHA256_DARWIN_AMD64__"
    end
  end

  on_linux do
    on_arm do
      url "__DOWNLOAD_BASE_URL__/agy-connect-linux-arm64"
      sha256 "__SHA256_LINUX_ARM64__"
    end

    on_intel do
      url "__DOWNLOAD_BASE_URL__/agy-connect-linux-amd64"
      sha256 "__SHA256_LINUX_AMD64__"
    end
  end

  def install
    binary = Dir["agy-connect-*"].first
    odie "agy-connect binary not found in downloaded archive" unless binary
    bin.install binary => "agy-connect"
  end

  def caveats
    <<~EOS
      Enroll your workstation using your organization portal URL or deep link:
        agy-connect login --control-plane <PORTAL_URL>

      Your existing ~/.gemini/config/config.json is backed up automatically.
      To revoke credentials and restore your original configuration at any time:
        agy-connect revert --yes
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/agy-connect version")
  end
end
