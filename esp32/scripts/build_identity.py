import subprocess

Import("env")


def git(*args):
    return subprocess.check_output(
        ["git", *args], cwd=env["PROJECT_DIR"], text=True, stderr=subprocess.DEVNULL
    ).strip()


try:
    revision = git("rev-parse", "HEAD")
    if git("status", "--porcelain", "--untracked-files=normal"):
        revision += "-dirty"
except (OSError, subprocess.CalledProcessError):
    revision = "unknown"

env.Append(CPPDEFINES=[("GATEOS_REVISION", env.StringifyMacro(revision))])
