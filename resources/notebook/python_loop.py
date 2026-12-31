# Persistent Python exec-loop kernel: one process per environment, reads one JSON request per line,
# runs it against a persistent namespace, and returns one JSON response per line. Not Jupyter.
# Node -> loop:  { "req_id", "code" }
# loop -> Node:  { "req_id", "stdout", "stderr", "error", "result", "cwd", "figures":[{"mime","path"}] }
import ast
import functools
import hashlib
from importlib.machinery import PathFinder
import io
import json
import os
import reprlib
import sys
import traceback
import types
import math
import random as _stdlib_random

# Bind native RNG APIs before user code. NumPy is optional; initializing its
# global RNG once at kernel startup also captures unseeded first-cell draws.
# No user objects, Generator instances or data files are traversed.
_standard_getstate = _stdlib_random.getstate
_standard_setstate = _stdlib_random.setstate
_finite_number = math.isfinite
_standard_rng_api = dict(vars(_stdlib_random))
try:
    import numpy as _numpy
    import numpy.random as _numpy_random
    _numpy_getstate = _numpy_random.get_state
    _numpy_setstate = _numpy_random.set_state
    _numpy_asarray = _numpy.asarray
    _numpy_array_type = _numpy.ndarray
    _numpy_rng_api = dict(vars(_numpy_random))
except Exception:
    _numpy = _numpy_random = None
    _numpy_rng_api = {}


def _rng_api_unchanged():
    for name, module, baseline in (("random", _stdlib_random, _standard_rng_api),
                                   ("numpy.random", _numpy_random, _numpy_rng_api)):
        if module is None:
            if name in sys.modules:
                return False
            continue
        if sys.modules.get(name) is not module:
            return False
        current = vars(module)
        if any(current.get(key) is not value for key, value in baseline.items()
               if not key.startswith("__")):
            return False
    return True


def _validate_python_random_state(value):
    def gaussian(x, nullable=False):
        return (nullable and x is None) or (type(x) in (int, float) and _finite_number(x))

    def words(x, count):
        return type(x) is list and len(x) == count and all(
            type(word) is int and 0 <= word <= 4294967295 for word in x)

    if type(value) is not dict or value.get("state") != "available" or set(value) - {"state", "standard", "numpy"}:
        raise ValueError("Captured Python random state is unavailable or invalid")
    standard = value.get("standard")
    if (type(standard) is not dict or set(standard) != {"words", "gaussian"}
            or not words(standard["words"], 625) or standard["words"][-1] > 624
            or not gaussian(standard["gaussian"], True)):
        raise ValueError("Invalid standard-library random state")
    numpy_state = value.get("numpy")
    if "numpy" in value and (
            type(numpy_state) is not dict or set(numpy_state) != {"words", "position", "hasGaussian", "gaussian"}
            or not words(numpy_state["words"], 624)
            or type(numpy_state["position"]) is not int or not 0 <= numpy_state["position"] <= 624
            or type(numpy_state["hasGaussian"]) is not int or numpy_state["hasGaussian"] not in (0, 1)
            or not gaussian(numpy_state["gaussian"])):
        raise ValueError("Invalid NumPy random state")
    return standard, numpy_state


def _capture_python_random_state():
    try:
        if not _rng_api_unchanged():
            return {"state": "unavailable", "reason": "modified-rng"}
        version, words, gaussian = _standard_getstate()
        if version != 3:
            return {"state": "unavailable", "reason": "invalid-state"}
        value = {"state": "available", "standard": {"words": list(words), "gaussian": gaussian}}
        if _numpy_random is not None:
            name, words, position, has_gaussian, gaussian = _numpy_getstate()
            if name != "MT19937" or type(words) is not _numpy_array_type or words.shape != (624,):
                return {"state": "unavailable", "reason": "invalid-state"}
            value["numpy"] = {"words": words.tolist(), "position": position,
                              "hasGaussian": has_gaussian, "gaussian": gaussian}
        _validate_python_random_state(value)
        return value
    except Exception:
        return {"state": "unavailable", "reason": "capture-failed"}


def _restore_python_random_state(value):
    standard, numpy_state = _validate_python_random_state(value)
    if not _rng_api_unchanged():
        raise ValueError("Cannot restore modified Python RNG APIs")
    if numpy_state is not None and _numpy_random is None:
        raise ValueError("Captured random state requires NumPy")
    # Validate both snapshots before changing either RNG. No pickle or object deserialization.
    numpy_words = _numpy_asarray(numpy_state["words"], dtype="uint32") if numpy_state is not None else None
    _standard_setstate((3, tuple(standard["words"]), standard["gaussian"]))
    if numpy_state is not None:
        _numpy_setstate(("MT19937", numpy_words,
                         numpy_state["position"], numpy_state["hasGaussian"], numpy_state["gaussian"]))

# Protocol output must survive user code that reassigns fd 1; keep a private handle to the real stdout.
_protocol_out = os.fdopen(os.dup(1), "w", buffering=1)
_figures_dir = os.environ.get("OPEN_SCIENCE_KERNEL_FIGURES_DIR", "")
_text_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_TEXT_LIMIT_BYTES", 2 * 1024 * 1024))
_diagnostic_limit = min(16 * 1024, max(0, _text_limit))
_figure_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_FIGURE_LIMIT_BYTES", int(3.5 * 1024 * 1024)))
_figure_count_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_FIGURE_COUNT_LIMIT", 12))
_figure_total_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_FIGURE_TOTAL_LIMIT_BYTES", 8 * 1024 * 1024))
_png_canvas_limit = 128 * 1024**2
_namespace_variable_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_NAMESPACE_VARIABLE_LIMIT", 500))
_namespace_preview_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_NAMESPACE_PREVIEW_LIMIT_BYTES", 512))
_namespace_response_limit = int(os.environ.get("OPEN_SCIENCE_NOTEBOOK_NAMESPACE_RESPONSE_LIMIT_BYTES", 256 * 1024))


class _OutputBudget:
    def __init__(self, limit=_text_limit):
        self.remaining = max(0, limit)
        self.truncated = False

    def take(self, value):
        value = str(value)
        if self.remaining <= 0:
            self.truncated = self.truncated or bool(value)
            return ""
        # Every Python character needs at least one UTF-8 byte. Slice by the remaining byte count
        # before encoding so a single enormous print cannot allocate an equally enormous byte copy.
        candidate = value[:self.remaining] if len(value) > self.remaining else value
        data = candidate.encode("utf-8", errors="replace")
        if len(data) <= self.remaining:
            self.remaining -= len(data)
            if len(candidate) < len(value):
                self.truncated = True
            return data.decode("utf-8")
        prefix = data[:max(0, self.remaining)].decode("utf-8", errors="ignore")
        self.remaining -= len(prefix.encode("utf-8"))
        self.truncated = True
        return prefix

    def take_tail(self, value):
        value = str(value)
        if self.remaining <= 0:
            self.truncated = self.truncated or bool(value)
            return ""
        # Traceback exception names/messages live at the end. Bound the temporary encoding by first
        # taking at most `remaining` characters, then keep a valid UTF-8 suffix within the byte cap.
        candidate = value[-self.remaining:] if len(value) > self.remaining else value
        data = candidate.encode("utf-8", errors="replace")
        if len(data) <= self.remaining:
            self.remaining -= len(data)
            if len(candidate) < len(value):
                self.truncated = True
            return data.decode("utf-8")
        suffix = data[-self.remaining:].decode("utf-8", errors="ignore")
        self.remaining -= len(suffix.encode("utf-8"))
        self.truncated = True
        return suffix


def _safe_format_exception():
    """Diagnostics must not terminate the protocol, even for unusual exception frames/objects."""
    _, error, tb = sys.exc_info()
    try:
        return traceback.format_exc()
    except BaseException:
        # Python's rich traceback formatter may execute exception __str__, inspect frame locals
        # for NameError suggestions, or itself be modified by a library. This fallback uses only
        # interpreter-owned traceback fields and exact string arguments, never user formatting.
        try:
            chain = []
            seen = set()
            while error is not None and id(error) not in seen and len(chain) < 8:
                seen.add(id(error))
                frames = []
                while tb is not None:
                    code = tb.tb_frame.f_code
                    frames.append('  File "%s", line %s, in %s\n' %
                                  (code.co_filename, tb.tb_lineno, code.co_name))
                    tb = tb.tb_next
                name = type.__getattribute__(type(error), "__name__")
                args = BaseException.__getattribute__(error, "args")
                message = args[0] if args and type(args[0]) is str else "<message unavailable>"
                chain.append("".join(frames) + name + ": " + message + "\n")
                cause = BaseException.__getattribute__(error, "__cause__")
                if cause is None and not BaseException.__getattribute__(error, "__suppress_context__"):
                    cause = BaseException.__getattribute__(error, "__context__")
                error = cause
                tb = BaseException.__getattribute__(error, "__traceback__") if error is not None else None
            return ("Traceback (fallback; rich formatting failed):\n" +
                    "\nChained exception:\n".join(reversed(chain)))
        except BaseException:
            return "Python execution failed; exception diagnostics are unavailable.\n"


def _fallback_response(req_id):
    budget = _OutputBudget(_diagnostic_limit)
    error = budget.take_tail(_safe_format_exception())
    # A failure in post-execution metadata collection may have brought us here. Do not call those
    # same collectors unguarded while constructing the final protocol response.
    try:
        cwd = os.getcwd()
    except BaseException:
        cwd = ""
    try:
        environment = _capture_environment()
    except BaseException:
        environment = {}
    return {"stdout": "", "stderr": "", "error": error,
            "result": None, "cwd": cwd, "figures": [],
            "output_truncated": budget.truncated, "environment": environment, "req_id": req_id}


class _BudgetTextIO(io.TextIOBase):
    def __init__(self, budget):
        self._budget = budget
        self._parts = []

    def write(self, value):
        value = str(value)
        captured = self._budget.take(value)
        if captured:
            self._parts.append(captured)
        return len(value)

    def getvalue(self):
        return "".join(self._parts)

    def flush(self):
        return None

# Protected-dirs audit hook, injected once into the persistent namespace. This is a DATA kernel with
# NO outbound connector access: host.mcp lives only in the control-plane REPL kernel, and connector
# data reaches python via the ./handoff channel. The namespace intentionally exposes no `host` symbol.
_package_usage_state = {'external': False}
_BOOTSTRAP = r'''
import os, re, shlex, sys, warnings
warnings.filterwarnings("ignore", message=".*is non-interactive, and thus cannot be shown")

def _guard_path(value):
    if isinstance(value, int):
        if sys.platform == "darwin":
            try:
                import fcntl
                descriptor_path = fcntl.fcntl(value, 50, bytes(1024)).split(bytes([0]), 1)[0]
                if descriptor_path:
                    return os.path.normcase(os.path.realpath(os.fsdecode(descriptor_path)))
            except (ImportError, OSError):
                pass
        for directory in ("/proc/self/fd", "/dev/fd"):
            descriptor_path = os.path.join(directory, str(value))
            if os.path.exists(descriptor_path):
                return os.path.normcase(os.path.realpath(descriptor_path))
        raise TypeError("the file descriptor cannot be resolved to a path")
    return os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(value))))

def _install_protected_paths_policy(entries):
    guard_path = _guard_path
    protected_dirs = frozenset(
        guard_path(entry)
        for entry in entries
        if isinstance(entry, str) and entry
    )
    if not protected_dirs:
        return

    def audit(event, args):
        if event != "open" or not args:
            return
        target = args[0]
        if target is None or isinstance(target, int):
            return
        try:
            resolved = guard_path(target)
        except (TypeError, ValueError):
            return
        for directory in protected_dirs:
            if resolved == directory or resolved.startswith(directory + os.sep):
                raise PermissionError("Access to protected application files is not allowed.")

    sys.addaudithook(audit)
_runtime_dir_value = os.environ.get("OPEN_SCIENCE_RUNTIME_DIR", "")
_managed_runtime_dir = _guard_path(_runtime_dir_value) if _runtime_dir_value else ""
_cache_dir_value = os.environ.get("OPEN_SCIENCE_NOTEBOOK_CACHE_DIR", "")
_managed_cache_dir = _guard_path(_cache_dir_value) if _cache_dir_value else ""

def _path_is_within(path, directory):
    return bool(directory) and (path == directory or path.startswith(directory + os.sep))

if not (
    _managed_runtime_dir
    and _managed_cache_dir != _managed_runtime_dir
    and _path_is_within(_managed_cache_dir, _managed_runtime_dir)
):
    _managed_cache_dir = ""

def _runtime_path_is_blocked(path):
    return _path_is_within(path, _managed_runtime_dir) and not _path_is_within(
        path, _managed_cache_dir
    )

_package_mutation_command = re.compile(
    r"(?:\b(?:micromamba|mamba|conda|pip|pip3|pipx|uv|poetry)(?:\.exe)?\b.{0,160}"
    r"\b(?:install|uninstall|update|upgrade|remove|create|sync|add|venv)\b|"
    r"\b(?:python|python3|py)(?:\.\d+)?(?:\.exe)?\b.{0,80}\s-m\s+"
    r"(?:(?:venv|virtualenv|ensurepip)\b|pip\b.{0,100}\b(?:install|uninstall|wheel)\b)|"
    r"\bR(?:script)?(?:\.exe)?\b.{0,120}(?:\bCMD\s+INSTALL\b|"
    r"(?:install|remove|update)\.packages\b))",
    re.IGNORECASE | re.DOTALL,
)
_runtime_write_command = re.compile(
    r"(?:\b(?:rm|mv|cp|install|mkdir|touch|truncate|chmod|chown|ln|tee|sed|perl|dd)\b|"
    r"\b(?:open|write_text|write_bytes|writeFile|writeFileSync|mkdtemp|mkdtempSync)\s*\(|"
    r"\b(?:os|shutil)\.(?:remove|unlink|rename|replace|mkdir|makedirs|rmdir|removedirs|"
    r"chmod|chown|truncate|copy|copy2|copytree|move|rmtree)\s*\(|"
    r"\b(?:unlink|file\.remove|file\.rename|file\.create|dir\.create|writeLines|writeBin|"
    r"save|saveRDS)\s*\(|"
    r"\b(?:New-Item|Remove-Item|Set-Content|Add-Content|Clear-Content|Out-File)\b|"
    r"\[IO\.File\]::(?:WriteAllText|AppendAllText|WriteAllBytes|Create|Delete)\s*\()",
    re.IGNORECASE | re.DOTALL,
)

def _command_text(value):
    if isinstance(value, (list, tuple)):
        return " ".join(str(part) for part in value)
    if isinstance(value, (str, bytes)):
        return value.decode(errors="replace") if isinstance(value, bytes) else value
    return str(value)

def _blocked_environment_mutation(*_args, **_kwargs):
    raise PermissionError(
        "Package/environment mutation is not allowed in a Python cell; use manage_packages."
    )

def _command_name(value):
    return os.path.basename(str(value).strip("\"'")).casefold()

def _package_words_mutate(words):
    if not words:
        return False
    normalized = [part.decode(errors="replace") if isinstance(part, bytes) else str(part) for part in words]
    command_index = 0
    while command_index < len(normalized):
        name = _command_name(normalized[command_index]).removesuffix(".exe")
        if name not in ("sudo", "env", "command", "exec"):
            break
        command_index += 1
        while command_index < len(normalized) and (
            normalized[command_index].startswith("-") or "=" in normalized[command_index]
        ):
            command_index += 1
    if command_index >= len(normalized):
        return False
    executable = _command_name(normalized[command_index]).removesuffix(".exe")
    argv = normalized[command_index:]
    if executable in ("sh", "bash", "zsh") and "-c" in argv:
        index = argv.index("-c")
        return _command_mutates_packages(argv[index + 1] if index + 1 < len(argv) else "")
    if executable in ("cmd",) and any(part.casefold() == "/c" for part in argv):
        index = next(i for i, part in enumerate(argv) if part.casefold() == "/c")
        return _command_mutates_packages(" ".join(argv[index + 1:]))
    if executable in ("powershell", "pwsh"):
        flags = [part.casefold() for part in argv]
        if "-command" in flags or "-c" in flags:
            index = flags.index("-command") if "-command" in flags else flags.index("-c")
            return _command_mutates_packages(" ".join(argv[index + 1:]))
    installers = {
        "micromamba", "mamba", "conda", "pip", "pip3", "pipx", "uv", "poetry",
        "python", "python3", "py", "r", "rscript", "node", "nodejs",
    }
    is_installer = executable in installers or bool(re.fullmatch(r"python\d+(?:\.\d+)*", executable))
    return is_installer and bool(_package_mutation_command.search(" ".join(argv)))

def _command_mutates_packages(command):
    if isinstance(command, (list, tuple)):
        return _package_words_mutate(command)
    lexer = shlex.shlex(_command_text(command), posix=True, punctuation_chars=";&|")
    lexer.whitespace_split = True
    lexer.commenters = ""
    current = []
    for token in lexer:
        if token in (";", "&&", "||", "|"):
            if _package_words_mutate(current):
                return True
            current = []
        else:
            current.append(token)
    return _package_words_mutate(current)

def _text_references_managed_runtime(text):
    comparable = os.path.normcase(str(text)).replace("\\", "/")
    root = os.path.normcase(_managed_runtime_dir).replace("\\", "/")
    return bool(root and root in comparable) or "OPEN_SCIENCE_RUNTIME_DIR" in str(text)

def _runtime_target_is_managed(value):
    text = str(value).strip().strip("\"'")
    try:
        resolved = _guard_path(os.path.expandvars(os.path.expanduser(text)))
    except (TypeError, ValueError):
        return _text_references_managed_runtime(text)
    return _runtime_path_is_blocked(resolved)

def _runtime_write_targets(words, redirections=()):
    if not words:
        return None
    executable = _command_name(words[0])
    args = [str(value) for value in words[1:]]
    supported = {
        "rm", "mv", "cp", "install", "mkdir", "touch", "truncate", "chmod", "chown",
        "ln", "tee", "sed", "perl", "dd",
    }
    if executable.removesuffix(".exe") not in supported:
        return None
    executable = executable.removesuffix(".exe")
    target_directory = next(
        (value.split("=", 1)[1] for value in args if value.startswith("--target-directory=")),
        None,
    )
    if target_directory:
        return [*redirections, target_directory]
    if "-t" in args and args.index("-t") + 1 < len(args):
        return [*redirections, args[args.index("-t") + 1]]
    if executable == "dd":
        return [*redirections, *(value[3:] for value in args if value.startswith("of="))]
    positional = [value for value in args if not value.startswith("-")]
    if executable == "ln":
        return [*redirections, *positional]
    if executable in ("cp", "install"):
        return [*redirections, *positional[-1:]]
    if executable == "mv":
        return [*redirections, *positional]
    if executable in ("chmod", "chown"):
        return [*redirections, *positional[1:]]
    if executable in ("sed", "perl"):
        return [*redirections, *positional[-1:]] if any(
            value.startswith("-") and "i" in value for value in args
        ) else list(redirections)
    return [*redirections, *positional]

def _shell_writes_managed_runtime(source):
    lexer = shlex.shlex(str(source), posix=True, punctuation_chars=";&|>")
    lexer.whitespace_split = True
    lexer.commenters = ""
    commands, current = [], []
    for token in lexer:
        if token in (";", "&&", "||", "|"):
            if current:
                commands.append(current)
                current = []
        else:
            current.append(token)
    if current:
        commands.append(current)
    for words in commands:
        redirections, argv, index = [], [], 0
        while index < len(words):
            token = words[index]
            if token.startswith(">"):
                if token == ">" or set(token) == {">"}:
                    if index + 1 < len(words):
                        redirections.append(words[index + 1])
                        index += 2
                        continue
                else:
                    redirections.append(token.lstrip(">"))
                    index += 1
                    continue
            argv.append(token)
            index += 1
        targets = _runtime_write_targets(argv, redirections)
        if targets is not None:
            if any(_runtime_target_is_managed(target) for target in targets):
                return True
            if _text_references_managed_runtime(" ".join(words)) and any(
                "$" in str(target) or "%" in str(target) for target in targets
            ):
                return True
            continue
        text = " ".join(words)
        if _text_references_managed_runtime(text) and _runtime_write_command.search(text):
            return True
    return False

def _command_writes_managed_runtime(command):
    if isinstance(command, (list, tuple)):
        words = [part.decode(errors="replace") if isinstance(part, bytes) else str(part) for part in command]
        if not words:
            return False
        executable = _command_name(words[0]).removesuffix(".exe")
        if executable in ("sh", "bash", "zsh") and "-c" in words:
            index = words.index("-c")
            return _shell_writes_managed_runtime(words[index + 1] if index + 1 < len(words) else "")
        targets = _runtime_write_targets(words)
        if targets is not None:
            return any(_runtime_target_is_managed(target) for target in targets)
        text = _command_text(words)
        return _text_references_managed_runtime(text) and bool(_runtime_write_command.search(text))
    return _shell_writes_managed_runtime(_command_text(command))

# A child interpreter can use distributions that never appear in this Kernel's module list.
def _protected_paths_audit(event, args, _package_usage_state=_package_usage_state):
    if event in ("subprocess.Popen", "os.system", "os.posix_spawn", "os.exec") and args:
        command = args[1] if event in ("subprocess.Popen", "os.posix_spawn", "os.exec") and len(args) > 1 else args[0]
        if _command_mutates_packages(command):
            _blocked_environment_mutation()
        if _command_writes_managed_runtime(command):
            _blocked_environment_mutation()
        executable = command[0] if isinstance(command, (list, tuple)) and command else command
        executable = os.fsdecode(executable) if isinstance(executable, bytes) else str(executable)
        name = _command_name(executable).lower().removesuffix(".exe")
        if (
            event == "os.system"
            or re.fullmatch(r"(?:python(?:[0-9.]+)?|py|r|rscript|sh|bash|zsh|cmd|powershell|pwsh)", name)
            or executable.startswith(sys.prefix + os.sep)
            or executable.lower().endswith((".py", ".r", ".sh", ".bat", ".cmd"))
        ):
            _package_usage_state["external"] = True
        return
    if event in (
        "os.remove", "os.rmdir", "os.mkdir", "os.chmod", "os.chown", "os.truncate"
    ) and args:
        targets = [args[0]]
    elif event in ("os.rename", "os.link", "os.symlink") and len(args) > 1:
        targets = [args[0], args[1]]
    else:
        targets = []
    for target in targets:
        try:
            resolved = _guard_path(target)
        except (TypeError, ValueError):
            continue
        if _runtime_path_is_blocked(resolved):
            _blocked_environment_mutation()

    if event != "open" or not args:
        return
    target = args[0]
    if target is None or isinstance(target, int):
        return
    try:
        resolved = _guard_path(target)
    except (TypeError, ValueError):
        return
    mode = args[1] if len(args) > 1 else None
    flags = args[2] if len(args) > 2 else 0
    write_open = (
        isinstance(mode, str) and any(marker in mode for marker in ("w", "a", "x", "+"))
    ) or (
        isinstance(flags, int)
        and bool(flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND))
    )
    if write_open and os.path.basename(resolved).casefold() == "pyvenv.cfg":
        _blocked_environment_mutation()
    if write_open and _runtime_path_is_blocked(resolved):
        _blocked_environment_mutation()
sys.addaudithook(_protected_paths_audit)

# `venv.create` is pure Python and can otherwise be reached through dynamically assembled names that
# no source scanner can recognize. Patch both public entry points inside this persistent process; the
# audit hook above independently rejects the characteristic pyvenv.cfg write and installer subprocesses.
import venv as _open_science_venv
_open_science_venv.create = _blocked_environment_mutation
_open_science_venv.EnvBuilder.create = _blocked_environment_mutation
try:
    import ensurepip as _open_science_ensurepip
    _open_science_ensurepip.bootstrap = _blocked_environment_mutation
except ImportError:
    pass
try:
    import pip._internal as _open_science_pip_internal
    import pip._internal.cli.main as _open_science_pip_cli
    import pip._internal.commands as _open_science_pip_commands
    _open_science_pip_internal.main = _blocked_environment_mutation
    _open_science_pip_cli.main = _blocked_environment_mutation

    # `pip._internal.commands.create_command()` bypasses both public `main` functions and returns a
    # command object whose `main()` can mutate the current interpreter in-process. Guard the factory
    # as well as the concrete mutation command methods: the latter also covers direct construction of
    # InstallCommand/UninstallCommand without going through the factory. Inspection commands such as
    # `pip list` remain available.
    _open_science_pip_create_command = _open_science_pip_commands.create_command
    def _guarded_pip_create_command(name, *args, **kwargs):
        if str(name).strip().casefold() in ("install", "uninstall"):
            _blocked_environment_mutation()
        return _open_science_pip_create_command(name, *args, **kwargs)
    _open_science_pip_commands.create_command = _guarded_pip_create_command
    if hasattr(_open_science_pip_cli, "create_command"):
        _open_science_pip_cli.create_command = _guarded_pip_create_command

    for _module_name, _class_name in (
        ("pip._internal.commands.install", "InstallCommand"),
        ("pip._internal.commands.uninstall", "UninstallCommand"),
    ):
        try:
            _module = __import__(_module_name, fromlist=[_class_name])
            _command_class = getattr(_module, _class_name)
            for _method_name in ("main", "_main", "run"):
                if hasattr(_command_class, _method_name):
                    setattr(_command_class, _method_name, _blocked_environment_mutation)
        except (ImportError, AttributeError):
            pass
except ImportError:
    pass
'''

_globals = {"__name__": "__main__", "_package_usage_state": _package_usage_state}
exec(compile(_BOOTSTRAP, "<bootstrap>", "exec"), _globals)
_globals.pop("_package_usage_state")
_namespace_internal_bindings = dict(_globals)

_namespace_repr = reprlib.Repr()
_namespace_repr.maxlevel = 2
_namespace_repr.maxdict = 5
_namespace_repr.maxlist = 6
_namespace_repr.maxtuple = 6
_namespace_repr.maxset = 6
_namespace_repr.maxfrozenset = 6
_namespace_repr.maxdeque = 6
_namespace_repr.maxarray = 6
_namespace_repr.maxstring = min(256, _namespace_preview_limit)
_namespace_repr.maxlong = min(64, _namespace_preview_limit)
_namespace_repr.maxother = min(256, _namespace_preview_limit)


def _limit_namespace_text(value, limit):
    value = value if isinstance(value, str) else ""
    candidate = value[:limit] if len(value) > limit else value
    encoded = candidate.encode("utf-8", errors="replace")
    truncated = len(candidate) < len(value) or len(encoded) > limit
    if len(encoded) > limit:
        encoded = encoded[:limit]
        while encoded and (encoded[-1] & 0xC0) == 0x80:
            encoded = encoded[:-1]
        candidate = encoded.decode("utf-8", errors="ignore")
    return candidate, truncated


def _namespace_type_name(value):
    value_type = type(value)
    module = type.__getattribute__(value_type, "__module__")
    qualname = type.__getattribute__(value_type, "__qualname__")
    if not isinstance(module, str):
        module = ""
    if not isinstance(qualname, str) or not qualname:
        qualname = "object"
    name = qualname if module in ("", "builtins") else module + "." + qualname
    return _limit_namespace_text(name, 256)[0]


def _namespace_shape(value):
    value_type = type(value)
    if value_type in (str, bytes, bytearray, list, tuple, dict, set, frozenset):
        return f"{len(value)} items"
    return None


def _namespace_preview(value):
    value_type = type(value)
    try:
        if value_type is types.ModuleType:
            text = f"<module {getattr(value, '__name__', '')}>"
        elif value_type is types.FunctionType:
            text = f"<function {getattr(value, '__name__', '')}>"
        elif isinstance(value, type):
            text = f"<class {_namespace_type_name(value)}>"
        elif value_type in (list, tuple, dict, set, frozenset):
            text = f"{value_type.__name__} [{len(value)}]"
        elif value_type in (type(None), str, bytes, bytearray, int, float, complex, bool):
            text = _namespace_repr.repr(value)
        else:
            text = f"<{_namespace_type_name(value)}>"
    except Exception:
        text = f"<{_namespace_type_name(value)}>"
    return _limit_namespace_text(text, _namespace_preview_limit)


def _inspect_namespace(include_private=False):
    names = sorted(
        name for name in _globals if isinstance(name, str)
        if (name not in _namespace_internal_bindings or
            _globals[name] is not _namespace_internal_bindings[name])
        and (include_private or not name.startswith("_"))
    )
    variables = []
    remaining = max(0, _namespace_response_limit - 256)
    for name in names[:_namespace_variable_limit]:
        value = _globals[name]
        preview, preview_truncated = _namespace_preview(value)
        value_type = type(value)
        display_name, name_truncated = _limit_namespace_text(name, 1021)
        if name_truncated:
            display_name += "…"
        entry = {
            "name": display_name,
            "type": _namespace_type_name(value),
            "preview": preview,
        }
        if preview_truncated:
            entry["preview_truncated"] = True
        if name.startswith("_"):
            entry["is_private"] = True
        if value_type in (
            str, bytes, bytearray, int, float, complex, bool, list, tuple, dict, set, frozenset
        ):
            try:
                entry["size_bytes"] = sys.getsizeof(value)
            except Exception:
                # Custom __sizeof__ implementations can raise; size is optional metadata.
                pass
        shape = _namespace_shape(value)
        if shape:
            entry["shape"] = _limit_namespace_text(shape, 256)[0]
        # Match main()'s default ensure_ascii=True serialization so non-ASCII previews cannot
        # expand after this response-budget check.
        encoded_size = len(json.dumps(entry, separators=(",", ":")).encode("utf-8")) + 1
        if encoded_size > remaining:
            break
        variables.append(entry)
        remaining -= encoded_size
    return {
        "variable_count": len(names),
        "variables_truncated": len(variables) < len(names),
        "variables": variables,
    }


class _PngCanvasLimitError(ValueError):
    def __init__(self, width, height, size):
        amount = f"{size / 1024**3:.2f} GiB" if size >= 1024**3 else f"{size / 1024**2:.2f} MiB"
        super().__init__(
            f"PNG canvas {width:,} × {height:,} px requires {amount} of RGBA memory "
            f"(limit {_png_canvas_limit // 1024**2} MiB). Check annotation coordinates and "
            "axis limits, especially with tight cropping. If this size is intentional, split "
            "the figure or use vector output when the requested format permits."
        )


def _guard_agg_png(module):
    original = module.FigureCanvasAgg.print_png

    @functools.wraps(original)
    def print_png(canvas, *args, **kwargs):
        # With tight cropping Matplotlib calls this again after it applies the final bbox.
        if hasattr(canvas, "device_pixel_ratio"):
            width, height = canvas.get_width_height(physical=True)
        else:
            # Older Agg versions read the physical figure bbox directly.
            width, height = map(int, canvas.figure.bbox.size)
        size = width * height * 4
        if size > _png_canvas_limit:
            raise _PngCanvasLimitError(width, height, size)
        return original(canvas, *args, **kwargs)

    module.FigureCanvasAgg.print_png = print_png


class _AggLoader:
    def __init__(self, loader):
        self.loader = loader

    def __getattr__(self, name):
        return getattr(self.loader, name)

    def exec_module(self, module):
        self.loader.exec_module(module)
        _guard_agg_png(module)


class _AggFinder:
    module_name = "matplotlib.backends.backend_agg"

    @classmethod
    def find_spec(cls, fullname, path, target=None):
        if fullname != cls.module_name:
            return None
        spec = PathFinder.find_spec(fullname, path, target)
        if spec is not None and hasattr(spec.loader, "exec_module"):
            spec.loader = _AggLoader(spec.loader)
        return spec


# Renders every open matplotlib figure to a content-addressed PNG (inline-backend semantics).
# No-op when matplotlib was never imported, so a pure-compute cell pays nothing.
def _capture_figures():
    figures = []
    total_bytes = 0
    truncated = False
    warning = ""
    module = sys.modules.get("matplotlib")
    if module is None or not _figures_dir:
        return figures, truncated, warning
    try:
        from matplotlib._pylab_helpers import Gcf
    except Exception:
        return figures, truncated, warning
    for manager in list(Gcf.get_all_fig_managers()):
        try:
            buf = io.BytesIO()
            manager.canvas.figure.savefig(buf, format="png", bbox_inches="tight")
            data = buf.getvalue()
            if (len(figures) >= _figure_count_limit or len(data) > _figure_limit or
                    total_bytes + len(data) > _figure_total_limit):
                truncated = True
                continue
            digest = hashlib.sha256(data).hexdigest()
            path = os.path.join(_figures_dir, digest + ".png")
            with open(path, "wb") as handle:
                handle.write(data)
            figures.append({"mime": "image/png", "path": path})
            total_bytes += len(data)
        except _PngCanvasLimitError as exc:
            truncated = True
            if not warning:
                warning = f"PNG preview skipped (figure {manager.num}): {exc}\n"
        except Exception:
            continue
    return figures, truncated, warning


def _close_open_figures():
    # Only touch pyplot when figure capture is configured and pyplot was already imported. This
    # keeps pure-compute cells and environments without automatic previews free of side effects.
    if not _figures_dir:
        return
    pyplot = sys.modules.get("matplotlib.pyplot")
    if pyplot is None:
        return
    try:
        pyplot.close("all")
    except Exception:
        # Cleanup must not replace the cell's original error or trigger another render.
        pass


def _capture_execution_context():
    import locale
    import time
    try:
        return {
            "locale": locale.setlocale(locale.LC_ALL, None)[:1024],
            "timezone": "/".join(time.tzname)[:256],
            "threadLimits": {name: os.environ[name][:32] for name in (
                "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
                "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS") if name in os.environ},
            "randomLibraries": [name for name in ("random", "numpy", "torch", "tensorflow") if name in sys.modules],
            "pythonRandomState": _capture_python_random_state(),
        }
    except Exception:
        return None


def _python_versions_match(left, right):
    if left == right:
        return True
    import re
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)*", left or "") or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)*", right or ""):
        return False
    def release(value):
        parts = [part.lstrip("0") or "0" for part in value.split(".")]
        while len(parts) > 1 and parts[-1] == "0":
            parts.pop()
        return parts
    return release(left) == release(right)


def _capture_environment(execution_context=None):
    packages = []
    seen = set()
    modules = list(sys.modules.items())
    loaded_roots = {name.split(".", 1)[0] for name, module in modules if module is not None}
    for module_name, module in modules:
        root_name = module_name.split(".", 1)[0]
        if not root_name or root_name.startswith("_") or root_name in seen or module is None:
            continue
        seen.add(root_name)
        root_module = sys.modules.get(root_name, module)
        version = getattr(root_module, "__version__", None)
        if version is not None:
            try:
                version = str(version)
            except Exception:
                version = None
        packages.append({
            "name": root_name,
            "version": version,
            "version_status": "known" if version else "unavailable",
            "ecosystem": "python",
            "evidence_sources": ["python-kernel-modules"],
            "loaded_state": "loaded",
        })
    # Map import roots to distributions before attesting that an installed package is unused.
    # Names differ for packages such as Pillow/PIL and python-dateutil/dateutil.
    try:
        import importlib.metadata as metadata
        import re
        normalize = lambda name: re.sub(r"[-_.]+", "-", name).lower()
        roots_by_distribution = {}
        owners_by_root = metadata.packages_distributions()
        loaded_paths = {
            os.path.realpath(path)
            for _, module in modules
            if isinstance(path := getattr(module, "__file__", None), str)
        }
        # A module remains loaded after its directory is removed from sys.path. Inspect that
        # original directory as well, rather than attributing it to a newly shadowing package.
        metadata_paths = list(sys.path)
        for root in loaded_roots:
            module = sys.modules.get(root)
            path = getattr(module, "__file__", None)
            if isinstance(path, str):
                directory = os.path.dirname(os.path.realpath(path))
                metadata_paths.append(os.path.dirname(directory) if hasattr(module, "__path__") else directory)
        metadata_paths = list(dict.fromkeys(os.path.realpath(path) for path in metadata_paths if isinstance(path, str)))
        distributions = list(metadata.distributions(path=metadata_paths))
        versions_by_location = {}
        for dist in distributions:
            name = dist.metadata.get("Name")
            if name:
                location = (normalize(name), os.path.normcase(os.path.realpath(dist.locate_file(""))))
                versions = versions_by_location.setdefault(location, [])
                if not any(_python_versions_match(dist.version, version) for version in versions):
                    versions.append(dist.version)
                for root in (dist.read_text("top_level.txt") or "").split():
                    owners_by_root.setdefault(root, []).append(name)
        for root, names in owners_by_root.items():
            for name in names:
                roots_by_distribution.setdefault(normalize(name), set()).add(root)
        by_name = {normalize(package["name"]): package for package in packages}
        for dist in distributions:
            name = dist.metadata.get("Name")
            if not name:
                continue
            key = normalize(name)
            roots = roots_by_distribution.get(key)
            loaded = bool(roots and roots.intersection(loaded_roots))
            ownership_known = bool(roots)
            if loaded:
                # Match actual loaded files, including shared namespaces and multiple copies of
                # the same distribution. Import names alone do not establish installation identity.
                files = dist.files
                ownership_known = files is not None
                loaded = bool(files is not None and any(
                    os.path.realpath(dist.locate_file(file)) in loaded_paths for file in files
                ))
                if files is None:
                    # Legacy metadata can omit RECORD. A concrete top-level module path still
                    # identifies ordinary packages; shared namespaces remain unknown.
                    loaded = any(
                        os.path.realpath(dist.locate_file(path)) in loaded_paths
                        for root in roots
                        for path in (root + ".py", root + "/__init__.py")
                    )
                    ownership_known = loaded
            location = (key, os.path.normcase(os.path.realpath(dist.locate_file(""))))
            if loaded and len(versions_by_location.get(location, [])) > 1:
                # Stale dist-info records can claim the same files. A path hit alone cannot
                # establish which version is loaded; unresolved claims must not become unused.
                root_versions = [
                    str(version)
                    for root in (roots or ())
                    if (module := sys.modules.get(root)) is not None
                    and isinstance(path := getattr(module, "__file__", None), str)
                    and any(os.path.realpath(dist.locate_file(file)) == os.path.realpath(path) for file in (dist.files or ()))
                    and (version := getattr(module, "__version__", None)) is not None
                ]
                loaded = bool(root_versions) and all(_python_versions_match(version, dist.version) for version in root_versions)
                ownership_known = loaded
            existing = by_name.get(key)
            if existing and loaded and (not existing["version"] or _python_versions_match(existing["version"], dist.version)):
                existing["version"] = dist.version
                existing["version_status"] = "known" if dist.version else "unavailable"
                existing["evidence_sources"] = ["python-kernel-modules", "python-importlib-metadata"]
                continue
            packages.append({
                "name": name,
                "version": dist.version,
                "version_status": "known" if dist.version else "unavailable",
                "ecosystem": "python",
                "evidence_sources": ["python-kernel-modules", "python-importlib-metadata"],
                "loaded_state": "loaded" if loaded else ("installed-only" if ownership_known and not _package_usage_state["external"] else "unknown"),
            })
    except Exception:
        # Without distribution mapping, retain the legacy module observation. The main process
        # must not treat interpreter-only inventory rows as evidence of unused dependencies.
        pass
    packages.sort(key=lambda package: package["name"].casefold())
    return {
        "runtime_version": ".".join(str(part) for part in sys.version_info[:3]),
        "packages": packages,
        **({"execution_context": execution_context} if execution_context else {}),
    }


# Runs one request against the persistent namespace: execs all but a trailing bare expression, then
# evals that expression so its repr echoes like a REPL. KeyboardInterrupt (from a SIGINT timeout) is
# caught so the process survives and the driver can map the reply to a timeout.
def _run(code, replay_random_state=None):
    if replay_random_state is not None:
        _restore_python_random_state(replay_random_state)
    context_before = _capture_execution_context()
    output_budget = _OutputBudget(_text_limit - _diagnostic_limit)
    diagnostic_budget = _OutputBudget(_diagnostic_limit)
    out, err = _BudgetTextIO(output_budget), _BudgetTextIO(output_budget)
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    error = None
    result = None
    execution_started = False
    try:
        parsed = ast.parse(code, mode="exec")
        body = parsed.body
        tail = None
        if body and isinstance(body[-1], ast.Expr):
            tail = ast.Expression(body.pop().value)
        if body:
            compiled_body = compile(ast.Module(body, type_ignores=[]), "<cell>", "exec")
            execution_started = True
            exec(compiled_body, _globals)
        if tail is not None:
            compiled_tail = compile(tail, "<cell>", "eval")
            execution_started = True
            value = eval(compiled_tail, _globals)
            if value is not None:
                result = output_budget.take(repr(value))
    except KeyboardInterrupt:
        error = diagnostic_budget.take_tail("KeyboardInterrupt\n" + _safe_format_exception())
    except SystemExit:
        # A cell calling sys.exit()/exit() raises SystemExit (a BaseException, not Exception). Report
        # it as a normal cell error so the kernel survives instead of the process exiting.
        error = diagnostic_budget.take_tail(_safe_format_exception())
    except Exception:
        error = diagnostic_budget.take_tail(_safe_format_exception())
    finally:
        sys.stdout, sys.stderr = old_out, old_err
    figures = []
    figures_truncated = False
    preview_warning = ""
    try:
        if error is None:
            figures, figures_truncated, preview_warning = _capture_figures()
    finally:
        _close_open_figures()
    stderr = err.getvalue()
    if preview_warning:
        separator = "\n" if stderr and not stderr.endswith("\n") else ""
        stderr += diagnostic_budget.take(separator + preview_warning)
    return {"stdout": out.getvalue(), "stderr": stderr, "error": error,
            "execution_started": execution_started,
            "result": result, "cwd": os.getcwd(), "figures": figures,
            "output_truncated": output_budget.truncated or diagnostic_budget.truncated or figures_truncated,
            "environment": _capture_environment({"schemaVersion": 1, "before": context_before,
                "after": _capture_execution_context()})}


def main():
    # Keep Matplotlib optional and its imports attributable to the cell that uses it.
    if PathFinder in sys.meta_path:
        sys.meta_path.insert(sys.meta_path.index(PathFinder), _AggFinder)
    loaded_agg = sys.modules.get(_AggFinder.module_name)
    if loaded_agg is not None:
        _guard_agg_png(loaded_agg)
    # Install read-protection hooks before producer code can run, then remove the factory from the
    # producer namespace. Every update registers a new immutable root snapshot; no mutable policy
    # state or updater is retained in producer globals, function defaults, or an exposed closure.
    install_protected_paths_policy = _globals.pop("_install_protected_paths_policy")
    install_protected_paths_policy(
        os.environ.get("OPEN_SCIENCE_PROTECTED_DIRS", "").split(os.pathsep)
    )
    # The Node host always frames requests as UTF-8 JSON. On Windows, a piped stdin otherwise uses
    # the active ANSI code page (for example GBK with surrogateescape), which corrupts non-ASCII
    # source before it reaches ast.parse.
    sys.stdin.reconfigure(encoding="utf-8", errors="strict")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except Exception:
            continue
        req_id = request.get("req_id")
        try:
            # The emit (dumps/write/flush) stays inside this guard too: a soft-timeout
            # SIGINT (KeyboardInterrupt) can land at any point while handling a request,
            # including during figure capture or the response write itself. Catching it
            # here means the loop always survives instead of dying mid-request.
            if request.get("operation") == "inspect_namespace":
                response = {"namespace": _inspect_namespace(request.get("include_private") is True)}
            else:
                install_protected_paths_policy(request.get("protected_dirs", []))
                scoped = request.pop("session_env", {})
                previous = {name: os.environ.get(name) for name in scoped}
                try:
                    os.environ.update(scoped)
                    response = _run(request.get("code", ""), request.get("python_random_state"))
                finally:
                    for name, original in previous.items():
                        if original is None:
                            os.environ.pop(name, None)
                        else:
                            os.environ[name] = original
                    scoped.clear()
            response["req_id"] = req_id
            _protocol_out.write(json.dumps(response, separators=(",", ":")) + "\n")
            _protocol_out.flush()
        except (KeyboardInterrupt, Exception):
            # A soft-timeout SIGINT (KeyboardInterrupt) can land during figure capture or the response
            # write; catching it here keeps the loop alive. SystemExit from user code is already turned
            # into an error inside _run, so it doesn't reach this guard.
            fallback = _fallback_response(req_id)
            try:
                _protocol_out.write(json.dumps(fallback, separators=(",", ":")) + "\n")
                _protocol_out.flush()
            except Exception:
                # The fallback write itself failed (e.g. the pipe is gone). Nothing more we can safely
                # do, so drop this response and keep serving the next request.
                pass


if __name__ == "__main__":
    main()
