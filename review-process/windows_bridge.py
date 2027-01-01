import subprocess
from pathlib import Path, PureWindowsPath

from deep_review_hook import main


def wsl_working_directory(cwd):
    if PureWindowsPath(cwd).is_absolute():
        converted = subprocess.check_output(
            ["/usr/bin/wslpath", "-a", "-u", cwd], text=True,
        ).rstrip("\n")
        if not Path(converted).is_absolute():
            raise ValueError("Windows 작업 폴더를 Ubuntu 경로로 변환하지 못했어요.")
        return Path(converted)
    path = Path(cwd)
    if not path.is_absolute():
        raise ValueError("훅의 작업 폴더는 절대 경로여야 해요.")
    return path


if __name__ == "__main__":
    main(wsl_working_directory)
