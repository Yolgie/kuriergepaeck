"""Run the isolated Compose suite with a unique project and bounded cleanup."""

from pathlib import Path
import subprocess
from uuid import uuid4

DIRECTORY = Path(__file__).resolve().parent
PROJECT = f"kuriergepaeck-e2e-{uuid4().hex[:12]}"
RESULT = DIRECTORY.parent.parent / "test-results" / "wormhole" / f"{PROJECT}.json"


def docker(*args, timeout, check=True, **kwargs):
    return subprocess.run(
        ["docker", *args], cwd=DIRECTORY, timeout=timeout, check=check, **kwargs
    )


def compose(*args, **kwargs):
    return docker("compose", "-p", PROJECT, *args, **kwargs)


def main():
    status = 1
    try:
        compose("build", timeout=900)
        compose("up", "--detach", "--wait", "--wait-timeout", "30", "mailbox", timeout=45)
        run = compose("run", "--no-deps", "-T", "--name", PROJECT, "e2e", timeout=180, check=False)
        status = run.returncode
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        print(f"E2E infrastructure stopped ({type(error).__name__}).", flush=True)
    finally:
        try:
            if status:
                RESULT.parent.mkdir(parents=True, exist_ok=True)
                copied = docker(
                    "cp", f"{PROJECT}:/opt/report/wormhole-report.json", str(RESULT),
                    timeout=15, check=False, capture_output=True,
                )
                if copied.returncode == 0:
                    print(f"Sanitized scenario report at {RESULT.relative_to(DIRECTORY.parent.parent)}")
        finally:
            # Remove the one-off container explicitly even after a timeout.
            try:
                docker("rm", "-f", PROJECT, timeout=20, check=False, capture_output=True)
            finally:
                compose("down", "--volumes", "--remove-orphans", "--rmi", "local", "--timeout", "5", timeout=30)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
