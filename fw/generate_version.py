#!/usr/bin/env python3

import subprocess
import os


def run_git(args, cwd):
    """Spustí git v adresáři projektu, vrátí stdout nebo None při chybě."""
    try:
        result = subprocess.run(['git'] + args, capture_output=True, text=True, cwd=cwd)
    except OSError:
        return None
    if result.returncode != 0:
        return None
    return result.stdout.strip()


def main(project_dir):
    git_hash = run_git(['rev-parse', '--short', 'HEAD'], project_dir) or "unknown"
    git_branch = run_git(['rev-parse', '--abbrev-ref', 'HEAD'], project_dir) or "unknown"
    # Release tag, pokud je HEAD přesně na tagu, jinak verze = git hash
    release_version = run_git(['describe', '--tags', '--exact-match', 'HEAD'], project_dir)

    build_version = release_version or git_hash

    # Generate version header
    version_content = f"""#ifndef VERSION_H
#define VERSION_H

#define GIT_HASH "{git_hash}"
#define GIT_BRANCH "{git_branch}"
#define BUILD_VERSION "{build_version}"

#endif // VERSION_H
"""

    # Write to include directory
    include_dir = os.path.join(project_dir, "include")
    os.makedirs(include_dir, exist_ok=True)

    with open(os.path.join(include_dir, "version.h"), "w") as f:
        f.write(version_content)

    print(f"Generated version.h with version: {build_version} (hash: {git_hash}, branch: {git_branch})")


# Pod PlatformIO (SCons) není definované __file__, proto se adresář
# projektu bere z prostředí buildu. Dřív tu NameError tiše spolkl
# `except: pass` a version.h zůstával ze starého buildu.
try:
    Import("env")  # noqa: F821 - dostupné jen pod SCons
except NameError:
    main(os.path.dirname(os.path.abspath(__file__)))
else:
    main(env.subst("$PROJECT_DIR"))  # noqa: F821
