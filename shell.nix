# Development shell for the volunteer-management app.
#
# Normally you never invoke this directly: direnv loads it automatically when
# you cd into the repo (see .envrc). To enter it by hand, run `nix-shell`.
#
# <nixpkgs> is resolved from NIX_PATH, which the NixOS /etc/profile sets for
# every login shell to the root channel (nixos-26.11). That channel's
# nodejs_24 is 24.22.3 — the same build already in the store — so the shell
# loads instantly with no rebuild and no network access.
{ pkgs ? import <nixpkgs> { } }:

pkgs.mkShell {
  name = "volunteer-management";

  packages = [
    # node, npm, npx, corepack
    pkgs.nodejs_24
  ];

  # Lets `vitest run` work without an `npx` prefix.
  # Paths are resolved at prompt time, so a later `npm install` takes effect
  # without needing a `direnv reload`.
  shellHook = ''
    export PATH="$PWD/node_modules/.bin:$PATH"
  '';
}
