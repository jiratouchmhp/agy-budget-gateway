import argparse
import os
import sys

from .changes import parse_changes
from .config import load_config
from .selector import select_jobs


def main() -> None:
    parser = argparse.ArgumentParser(prog="ciselect")
    parser.add_argument("--config", default="ci.toml")
    parser.add_argument("--main", action="store_true", help="a push to main, not a pull request")
    parser.add_argument("--all", action="store_true", help="do not look at the changes")
    options = parser.parse_args()

    config = load_config(options.config)
    changes = None if options.all else parse_changes(os.fsdecode(sys.stdin.buffer.read()))
    for name in select_jobs(config, changes, on_main=options.main):
        print(name)


if __name__ == "__main__":
    main()
