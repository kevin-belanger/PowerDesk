#!/bin/sh
# One job per isolated helper. Git credentials never enter the workspace helper.
set -eu
umask 022
stage="${PP_GIT_STAGE:-/transfer}"
exchange="${PP_GIT_EXCHANGE:-/exchange}"
workspace="${PP_GIT_WORKSPACE:-/conversations}"
case "${1:-}" in
    Username*) cat "$stage/auth/username"; exit ;;
    Password*) cat "$stage/auth/token"; exit ;;
esac
export LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=0
# Deny helpers, hooks, submodule recursion, alternate transports and credential redirects.
git_safe() {
    git -c credential.helper= -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always -c protocol.file.allow=always -c http.followRedirects=false -c submodule.recurse=false "$@"
}
action="$1"; shift
case "$action" in
    remote-*)
        url="$1"; shift
        export GIT_ASKPASS="$0"
        case "$action" in
            remote-refs) git_safe ls-remote --symref -- "$url" HEAD 'refs/heads/*' 'refs/tags/*' ;;
            remote-clone) git_safe clone --bare --no-recurse-submodules -- "$url" "$stage/exchange/remote.git" ;;
            remote-push)
                branch="$1"; dest="$2"
                git_safe check-ref-format "refs/heads/$branch"
                git_safe check-ref-format "refs/heads/$dest"
                [ -f "$stage/exchange/push.bundle" ] && [ ! -L "$stage/exchange/push.bundle" ]
                mkdir "$stage/private"
                git_safe init --bare "$stage/private/repo.git" >&2
                git_safe --git-dir="$stage/private/repo.git" fetch --no-tags --no-recurse-submodules "$stage/exchange/push.bundle" "refs/heads/$branch:refs/heads/source" >&2
                git_safe --git-dir="$stage/private/repo.git" push --porcelain -- "$url" "refs/heads/source:refs/heads/$dest"
                ;;
            *) exit 2 ;;
        esac
        ;;
    local-*)
        unset GIT_ASKPASS
        id="$1"; dir="$2"; url="$3"; branch="${4:-}"
        # The server validates IDs and folder names; never walk through symlinks.
        case "$id" in ''|*[!a-f0-9-]*) exit 2 ;; esac
        case "$dir" in ''|.*|-*|*[!a-zA-Z0-9._-]*) exit 2 ;; esac
        parent="$workspace/$id"
        [ -d "$parent" ] && [ ! -L "$parent" ]
        [ ! -L "$parent/repositories" ]
        mkdir -p "$parent/repositories"
        root="$parent/repositories/$dir"
        [ ! -L "$root" ]
        # The exchanged bare mirror may be owned by the service UID, not UID 1000.
        export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$exchange/remote.git"
        if [ "$action" = local-clone ]; then
            [ ! -e "$root" ]
            if [ -n "$branch" ]; then
                git_safe check-ref-format "refs/heads/$branch"
                git_safe clone --no-local --no-recurse-submodules --branch "$branch" -- "$exchange/remote.git" "$root"
            else
                git_safe clone --no-local --no-recurse-submodules -- "$exchange/remote.git" "$root"
            fi
            git_safe -C "$root" remote set-url origin "$url"
            exit
        fi
        [ -d "$root/.git" ] && [ ! -L "$root/.git" ]
        [ "$(git_safe -C "$root" rev-parse --show-toplevel)" = "$root" ]
        # Never publish to a different repository by accidentally selecting a local folder.
        [ "$(git_safe -C "$root" remote get-url origin)" = "$url" ]
        case "$action" in
            local-fetch)
                git_safe -C "$root" fetch --no-tags --no-recurse-submodules -- "$exchange/remote.git" '+refs/heads/*:refs/remotes/origin/*' 'refs/tags/*:refs/tags/*'
                ;;
            local-bundle)
                git_safe check-ref-format "refs/heads/$branch"
                git_safe -C "$root" bundle create "$exchange/push.bundle" "refs/heads/$branch"
                ;;
            *) exit 2 ;;
        esac
        ;;
    *) exit 2 ;;
esac
