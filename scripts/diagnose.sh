#!/usr/bin/env bash
# Read-only check of how iTerm answers the AppleScript this server relies on.
# Run it from an iTerm pane: scripts/diagnose.sh
# It types nothing and changes nothing; it only reads window and pane info.
set -u

echo "ITERM_SESSION_ID=${ITERM_SESSION_ID:-<not set>}"
own="${ITERM_SESSION_ID#*:}"
echo "own pane id (part after the colon): ${own:-<none>}"
echo

/usr/bin/osascript - "$own" <<'APPLESCRIPT'
on run argv
  set own to item 1 of argv
  set out to ""
  tell application "iTerm2"
    set out to out & "iTerm version: " & (version as string) & linefeed
    try
      set ids to (get id of windows)
      set out to out & "window ids: " & my joinList(ids) & linefeed
    on error e number n
      set out to out & "FAIL get id of windows: " & e & " (" & n & ")" & linefeed
      return out
    end try
    set found to false
    repeat with wi from 1 to (count of ids)
      set wid to item wi of ids
      try
        set w to window id wid
        set out to out & "window " & wid & ": " & (count of tabs of w) & " tab(s)" & linefeed
        repeat with ti from 1 to (count of tabs of w)
          repeat with si from 1 to (count of sessions of tab ti of w)
            set s to session si of tab ti of w
            set sid to id of s
            set mark to ""
            if sid is own then
              set mark to "   <-- this pane"
              set found to true
            end if
            set out to out & "  tab " & ti & " pane " & si & ": " & sid & "  " & (tty of s) & mark & linefeed
          end repeat
        end repeat
      on error e number n
        set out to out & "FAIL window " & wid & ": " & e & " (" & n & ")" & linefeed
      end try
    end repeat
    if own is not "" then
      if found then
        set out to out & "OK: this pane's ITERM_SESSION_ID matches an AppleScript session id" & linefeed
      else
        set out to out & "MISMATCH: no AppleScript session id equals this pane's ITERM_SESSION_ID" & linefeed
      end if
    end if
    -- The pattern the earlier build used. Expected to FAIL: inside this tell
    -- block, "contents" means iTerm's pane-text property.
    try
      set wRef to item 1 of (get windows)
      set w1 to contents of wRef
      set tRef to item 1 of (get tabs of w1)
      set t1 to contents of tRef
      set sRef to item 1 of (get sessions of t1)
      set s1 to contents of sRef
      set out to out & "old 'contents of' pattern: OK (" & (id of s1) & ")" & linefeed
    on error e number n
      set out to out & "old 'contents of' pattern: FAIL " & e & " (" & n & ")" & linefeed
    end try
  end tell
  return out
end run

on joinList(l)
  set s to ""
  repeat with i from 1 to (count of l)
    set s to s & (item i of l) & " "
  end repeat
  return s
end joinList
APPLESCRIPT
