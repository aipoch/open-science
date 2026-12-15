use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use base64::Engine;
use serde::{Deserialize, Serialize};

const WINDOWS_ACL_ACCESS_DENIED_MARKER: &str = "WINDOWS_ACL_ACCESS_DENIED";
const WINDOWS_ACL_TARGET_MISSING_MARKER: &str = "WINDOWS_ACL_TARGET_MISSING";
const WINDOWS_ACL_OPERATION_FAILED_MARKER: &str = "WINDOWS_ACL_OPERATION_FAILED";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AclFailure {
    code: String,
    path: String,
    access: String,
    stage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    win32_code: Option<u32>,
    message: String,
    remediation: String,
}

impl AclFailure {
    fn new(
        code: &str,
        path: impl Into<String>,
        access: &str,
        stage: &str,
        message: impl Into<String>,
        remediation: impl Into<String>,
    ) -> Self {
        Self {
            code: code.to_owned(),
            path: path.into(),
            access: access.to_owned(),
            stage: stage.to_owned(),
            win32_code: None,
            message: message.into(),
            remediation: remediation.into(),
        }
    }

    fn with_win32_code(mut self, code: u32) -> Self {
        self.win32_code = Some(code);
        self
    }
}

impl std::fmt::Display for AclFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let win32 = self
            .win32_code
            .map(|code| format!(" win32Code={code}"))
            .unwrap_or_default();
        write!(
            formatter,
            "{}: access={} path={} stage={}{}: {}. {}",
            self.code, self.access, self.path, self.stage, win32, self.message, self.remediation
        )
    }
}

impl std::error::Error for AclFailure {}

#[derive(Debug, Serialize)]
struct AclPreflightResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<AclFailure>,
}

fn acl_error_marker(code: u32) -> &'static str {
    match code {
        2 | 3 | 0x8007_0002 | 0x8007_0003 => WINDOWS_ACL_TARGET_MISSING_MARKER,
        5 | 1314 | 0x8007_0005 | 0x8007_0522 => WINDOWS_ACL_ACCESS_DENIED_MARKER,
        _ => WINDOWS_ACL_OPERATION_FAILED_MARKER,
    }
}

#[cfg(test)]
fn icacls_error_marker(status_code: Option<i32>) -> Option<&'static str> {
    Some(acl_error_marker(status_code.unwrap_or_default() as u32))
}

#[cfg(windows)]
mod wfp;

#[cfg(windows)]
mod directory_access;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LaunchSpec {
    executable: String,
    arguments: Vec<String>,
    #[serde(default)]
    verbatim_arguments: bool,
    cwd: String,
    read_only_roots: Vec<String>,
    #[serde(default)]
    optional_read_only_roots: Vec<String>,
    #[serde(default)]
    optional_read_write_roots: Vec<String>,
    read_write_roots: Vec<String>,
    denied_read_roots: Vec<String>,
    denied_write_roots: Vec<String>,
    termination_proof_path: Option<String>,
    termination_proof_token: Option<String>,
    #[serde(default)]
    termination_request_path: Option<String>,
    shell_control_pipe: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum AclPreflightScope {
    /// Validate the selected tree, including protected descendants that would not inherit the
    /// tree grant. Used before a folder grant is persisted.
    #[default]
    Tree,
    /// Validate only the selected path and its ancestors. Used for the per-command re-check:
    /// a protected descendant only narrows what the command can reach and is not a security
    /// boundary, so walking the whole tree on every command would not add authority checks.
    Target,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AclPreflightSpec {
    path: String,
    access: String,
    #[serde(default)]
    requested_path: Option<String>,
    #[serde(default)]
    scope: AclPreflightScope,
    #[serde(default)]
    filesystem: Option<AclPreflightFilesystem>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AclPreflightFilesystem {
    read_only_roots: Vec<String>,
    read_write_roots: Vec<String>,
    denied_read_roots: Vec<String>,
    denied_write_roots: Vec<String>,
}

#[derive(Serialize)]
struct ProcessTerminationProof<'a> {
    version: u8,
    token: &'a str,
    #[serde(rename = "processState")]
    process_state: &'a str,
}

fn write_process_proof_state(spec: &LaunchSpec, process_state: &'static str) -> Result<()> {
    match (&spec.termination_proof_path, &spec.termination_proof_token) {
        (Some(path), Some(token)) => fs::write(
            path,
            serde_json::to_vec(&ProcessTerminationProof {
                version: 1,
                token,
                process_state,
            })?,
        )
        .context("write process tree termination proof"),
        (None, None) => Ok(()),
        _ => bail!("incomplete process tree termination proof specification"),
    }
}

// A launch still preparing may create a child later. Only an abandoned preparation is a
// terminal never-started outcome; readers cache terminal proofs and may release ACLs immediately.
#[cfg(windows)]
struct PendingLaunchProof<'a> {
    spec: &'a LaunchSpec,
    armed: bool,
}

#[cfg(windows)]
impl<'a> PendingLaunchProof<'a> {
    fn new(spec: &'a LaunchSpec) -> Result<Self> {
        write_process_proof_state(spec, "termination-unknown")?;
        Ok(Self { spec, armed: true })
    }

    fn hand_off(&mut self) {
        self.armed = false;
    }
}

#[cfg(windows)]
impl Drop for PendingLaunchProof<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = write_process_proof_state(self.spec, "never-started");
        }
    }
}

fn termination_request_matches(spec: &LaunchSpec) -> bool {
    spec.termination_request_path
        .as_deref()
        .is_some_and(|path| {
            spec.termination_proof_token
                .as_deref()
                .is_some_and(|token| {
                    fs::read_to_string(path)
                        .map(|contents| contents == token)
                        .unwrap_or(false)
                })
        })
}

fn decode_launch_spec(encoded: &str) -> Result<LaunchSpec> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .context("invalid launch specification encoding")?;
    serde_json::from_slice(&bytes).context("invalid launch specification")
}

fn decode_acl_preflight_spec(encoded: &str) -> Result<AclPreflightSpec> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(encoded)
        .context("invalid ACL preflight specification encoding")?;
    serde_json::from_slice(&bytes).context("invalid ACL preflight specification")
}

fn quote_windows_argument(value: &str) -> String {
    if !value.is_empty() && !value.chars().any(|ch| ch.is_whitespace() || ch == '"') {
        return value.to_owned();
    }
    let mut output = String::from("\"");
    let mut backslashes = 0usize;
    for ch in value.chars() {
        if ch == '\\' {
            backslashes += 1;
            continue;
        }
        if ch == '"' {
            output.push_str(&"\\".repeat(backslashes * 2 + 1));
            output.push('"');
        } else {
            output.push_str(&"\\".repeat(backslashes));
            output.push(ch);
        }
        backslashes = 0;
    }
    output.push_str(&"\\".repeat(backslashes * 2));
    output.push('"');
    output
}

fn command_line(spec: &LaunchSpec) -> String {
    if spec.verbatim_arguments {
        return std::iter::once(quote_windows_argument(&spec.executable))
            .chain(spec.arguments.iter().cloned())
            .collect::<Vec<_>>()
            .join(" ");
    }
    std::iter::once(&spec.executable)
        .chain(spec.arguments.iter())
        .map(|argument| quote_windows_argument(argument))
        .collect::<Vec<_>>()
        .join(" ")
}

fn strip_utf8_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

fn command_capability_name(installation_id: &str, lease_id: &str) -> String {
    format!("open-science.notebook.{installation_id}.{lease_id}")
}

fn valid_lease_id(lease_id: &str) -> bool {
    lease_id.len() == 36
        && lease_id.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum AclGrant {
    ReadOnlyDirectory,
    ReadOnlyTree,
    ModifyTree,
}

fn path_is_within(path: &str, root: &Path) -> bool {
    let child = path
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase();
    let parent = root
        .to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase();
    child == parent || child.starts_with(&format!("{parent}\\"))
}

fn paths_equal(left: &str, right: &Path) -> bool {
    path_is_within(left, right) && path_is_within(&right.to_string_lossy(), Path::new(left))
}

fn parent_acl_grant_is_denied(path: &str, denied_read_roots: &[String]) -> bool {
    denied_read_roots
        .iter()
        .any(|denied| path_is_within(path, Path::new(denied)))
}

#[cfg(windows)]
fn parent_acl_grant_is_system_boundary(path: &str) -> bool {
    windows_host::system_boundary_roots()
        .iter()
        .any(|root| paths_equal(path, root.as_path()))
}

#[cfg(not(windows))]
fn parent_acl_grant_is_system_boundary(_path: &str) -> bool {
    false
}

fn parent_acl_grant_is_allowed(
    path: &str,
    denied_read_roots: &[String],
    appcontainer_reads_without_capability: bool,
    can_write_acl: bool,
) -> bool {
    !appcontainer_reads_without_capability
        && !parent_acl_grant_is_denied(path, denied_read_roots)
        && !parent_acl_grant_is_system_boundary(path)
        && can_write_acl
}

fn merge_acl_grant(grants: &mut BTreeMap<String, AclGrant>, path: String, access: AclGrant) {
    if access == AclGrant::ReadOnlyDirectory
        && matches!(
            grants.get(&path),
            Some(AclGrant::ReadOnlyTree | AclGrant::ModifyTree)
        )
    {
        return;
    }
    grants.insert(path, access);
}

fn acl_failure(
    code: &str,
    path: impl Into<String>,
    access: &str,
    stage: &str,
    message: impl Into<String>,
    remediation: impl Into<String>,
) -> anyhow::Error {
    AclFailure::new(code, path, access, stage, message, remediation).into()
}

fn is_windows_volume_root(path: &Path) -> bool {
    let value = path.to_string_lossy();
    value.len() == 3 && value.as_bytes().get(1) == Some(&b':')
}

fn is_unc_path(path: &str) -> bool {
    let normalized = path.replace('/', "\\");
    normalized
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("\\\\?\\UNC\\"))
        || (normalized.starts_with("\\\\")
            && !normalized.starts_with("\\\\?\\")
            && !normalized.starts_with("\\\\.\\"))
}

fn is_windows_profile_boundary(path: &Path) -> bool {
    let is_users_root = path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("Users"))
        && path.parent().is_some_and(is_windows_volume_root);
    let is_current_profile = std::env::var_os("USERPROFILE")
        .is_some_and(|profile| paths_equal(&profile.to_string_lossy(), path));
    is_users_root || is_current_profile
}

fn plan_writable_acl_grants(spec: &LaunchSpec) -> Result<BTreeMap<String, AclGrant>> {
    let mut grants = plan_required_path_acl_grants(spec)?;
    for root in &spec.read_write_roots {
        let protected = spec
            .denied_write_roots
            .iter()
            .filter(|denied| path_is_within(denied, Path::new(root)))
            .cloned()
            .collect::<Vec<_>>();
        if protected.iter().any(|path| !Path::new(path).exists()) {
            bail!("Windows AppContainer cannot project a missing protected write root");
        }
        if protected
            .iter()
            .any(|path| paths_equal(path, Path::new(root)))
        {
            grants.insert(root.clone(), AclGrant::ReadOnlyTree);
            continue;
        }
        if !Path::new(root).is_dir() && !protected.is_empty() {
            bail!(
                "Windows AppContainer cannot project a protected descendant through a non-directory root: {root}"
            );
        }
        grants.insert(root.clone(), AclGrant::ModifyTree);
        for path in protected {
            grants.insert(path, AclGrant::ReadOnlyTree);
        }
    }
    Ok(grants)
}

/// Required roots may be files or directories below a user-managed path whose ancestors do not
/// grant AppContainer traversal. A non-inheriting LIST_DIRECTORY ACE on each existing ancestor is
/// enough to reach the requested root without exposing the ancestor's descendants.
fn plan_required_path_acl_grants(spec: &LaunchSpec) -> Result<BTreeMap<String, AclGrant>> {
    let mut grants = BTreeMap::new();
    for root in spec
        .read_only_roots
        .iter()
        .chain(spec.read_write_roots.iter())
    {
        let mut parent = Path::new(root).parent();
        while let Some(path) = parent {
            // The volume root is already traversable by the AppContainer token. Never mutate its
            // ACL; only add list-only grants to user-managed ancestors below it.
            let explicit_read_only_root = spec
                .read_only_roots
                .iter()
                .any(|root| paths_equal(&path.to_string_lossy(), Path::new(root)));
            if path.parent().is_some_and(|ancestor| ancestor != path)
                && path.is_dir()
                && !explicit_read_only_root
                // Windows grants AppContainer traversal through the shared profile root and the
                // current profile directory. Do not generalize this exemption to arbitrary
                // volume children such as D:\\workspace, which may require an explicit lease.
                && !is_windows_profile_boundary(path)
                && !path
                    .parent()
                    .is_some_and(is_windows_profile_boundary)
            {
                merge_acl_grant(
                    &mut grants,
                    path.to_string_lossy().into_owned(),
                    AclGrant::ReadOnlyDirectory,
                );
            }
            parent = path.parent();
        }
    }
    Ok(grants)
}

#[cfg(windows)]
mod windows_host {
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs::{self, OpenOptions};
    use std::io::{Read, Write};
    use std::mem::{size_of, zeroed};
    use std::net::TcpListener;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::path::{Path, PathBuf};
    #[cfg(test)]
    use std::process::Command;
    use std::time::{Duration, Instant};

    use anyhow::{Context, Result, bail};
    use serde::{Deserialize, Serialize};
    use windows::Win32::Foundation::{
        CloseHandle, ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, GENERIC_READ, GENERIC_WRITE,
        HANDLE, HANDLE_FLAG_INHERIT, HLOCAL, LocalFree, SetHandleInformation, WAIT_ABANDONED,
        WAIT_EVENT, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::NetworkManagement::WindowsFirewall::{
        NetworkIsolationGetAppContainerConfig, NetworkIsolationSetAppContainerConfig,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
        ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
        GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
    };
    use windows::Win32::Security::Isolation::{
        CreateAppContainerProfile, DeleteAppContainerProfile,
        DeriveAppContainerSidFromAppContainerName, GetAppContainerFolderPath,
    };
    use windows::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACE_FLAGS, ACE_HEADER, ACL, ACL_REVISION_DS, ACL_SIZE_INFORMATION,
        AclSizeInformation, AddAccessAllowedAceEx, AddAce, CONTAINER_INHERIT_ACE,
        DACL_SECURITY_INFORMATION, DeriveCapabilitySidsFromName, EqualSid, FreeSid, GetAce,
        GetAclInformation, GetLengthSid, GetSecurityDescriptorControl, GetSecurityDescriptorDacl,
        GetTokenInformation, INHERITED_ACE, InitializeAcl, InitializeSecurityDescriptor,
        OBJECT_INHERIT_ACE, OBJECT_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, PSID, SE_DACL_AUTO_INHERIT_REQ, SE_DACL_AUTO_INHERITED,
        SE_DACL_DEFAULTED,
        SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES, SECURITY_DESCRIPTOR,
        SECURITY_DESCRIPTOR_CONTROL, SID_AND_ATTRIBUTES, SetFileSecurityW,
        SetSecurityDescriptorControl, SetSecurityDescriptorDacl, TOKEN_APPCONTAINER_INFORMATION,
        TOKEN_GROUPS, TOKEN_QUERY, TOKEN_USER, TokenAppContainerSid, TokenCapabilities, TokenUser,
        UNPROTECTED_DACL_SECURITY_INFORMATION,
    };
    #[cfg(test)]
    use windows::Win32::Storage::FileSystem::FILE_LIST_DIRECTORY;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_MODE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, GetDriveTypeW,
        GetVolumeInformationW, GetVolumePathNameW, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH, MoveFileExW, OPEN_EXISTING, PIPE_ACCESS_DUPLEX,
        PIPE_ACCESS_OUTBOUND, READ_CONTROL, ReadFile, SYNCHRONIZE, WRITE_DAC,
    };
    use windows::Win32::System::Com::{CoCreateGuid, CoTaskMemFree};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    };
    use windows::Win32::System::Memory::{GetProcessHeap, HEAP_FLAGS, HeapFree};
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_NOWAIT,
        PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PeekNamedPipe,
    };
    use windows::Win32::System::SystemServices::{SE_GROUP_ENABLED, SECURITY_DESCRIPTOR_REVISION};
    use windows::Win32::System::Threading::{
        CREATE_SUSPENDED, CreateMutexW, CreateProcessW, DeleteProcThreadAttributeList,
        EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess,
        GetProcessId, INFINITE, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
        OpenProcess, OpenProcessToken, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        PROCESS_ACCESS_RIGHTS, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE, ReleaseMutex, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
        STARTUPINFOW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
    };
    use windows::Win32::UI::Shell::{
        FOLDERID_Profile, FOLDERID_ProgramData, FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86,
        FOLDERID_Windows, KNOWN_FOLDER_FLAG, SHGetKnownFolderPath,
    };
    use windows::core::{BOOL, PCWSTR, PWSTR};

    use super::{
        AclFailure, AclGrant, AclPreflightResponse, AclPreflightScope, AclPreflightSpec, LaunchSpec,
        acl_failure, command_capability_name, command_line, is_unc_path,
        parent_acl_grant_is_allowed, parent_acl_grant_is_system_boundary, path_is_within,
        paths_equal, plan_writable_acl_grants, strip_utf8_bom, valid_lease_id, wfp,
    };

    const ACL_RESTORE_VERIFY_TIMEOUT: Duration = Duration::from_secs(2);
    const PROFILE_PREFIX: &str = "Aipoch.OpenScience.Notebook";
    const PROCESS_SYNCHRONIZE: PROCESS_ACCESS_RIGHTS = PROCESS_ACCESS_RIGHTS(0x0010_0000);
    const RECEIPT_SCHEMA: u32 = 5;
    const VERIFIED_JOURNAL_SCHEMA: u32 = 6;
    const LEGACY_ACL_LEASE_SCHEMA: u32 = 2;
    const ACL_LEASE_SCHEMA: u32 = 3;
    const ACL_STATE_SCHEMA: u32 = 1;
    const OPERATION_MUTEX: &str = "Local\\Aipoch.OpenScience.Notebook.Resources";
    const DIRECTORY_TRAVERSAL_ACCESS: u32 =
        FILE_TRAVERSE.0 | FILE_READ_ATTRIBUTES.0 | SYNCHRONIZE.0;

    fn known_folder_path(folder_id: &windows::core::GUID) -> Option<PathBuf> {
        let path = unsafe { SHGetKnownFolderPath(folder_id, KNOWN_FOLDER_FLAG(0), None).ok()? };
        let value = unsafe { path.to_string().ok() };
        unsafe { CoTaskMemFree(Some(path.0.cast())) };
        value.map(PathBuf::from)
    }

    pub(super) fn system_boundary_roots() -> Vec<PathBuf> {
        let mut roots = [
            &FOLDERID_Windows,
            &FOLDERID_ProgramData,
            &FOLDERID_ProgramFiles,
            &FOLDERID_ProgramFilesX86,
        ]
        .into_iter()
        .filter_map(|folder_id| known_folder_path(folder_id))
        .collect::<Vec<_>>();
        if let Some(profile) = known_folder_path(&FOLDERID_Profile) {
            if let Some(parent) = profile.parent() {
                roots.push(parent.to_owned());
            }
        }
        roots
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OwnershipRecord {
        schema_version: u32,
        installation_id: String,
        state: OwnershipState,
        profile_name: String,
        profile_sid: String,
        ownership_token: String,
        gateway_port: u16,
        wfp_sublayer_key: String,
        wfp_filter_keys: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        runtime_directory_access: Vec<RuntimeDirectoryAccess>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pending_runtime_access: Option<PendingRuntimeAccess>,
    }

    #[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    struct PendingRuntimeAccess {
        executable: String,
        // Identifies only the verification process's existing ACL lease; not a pipe credential.
        lease_id: String,
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RuntimeDirectoryAccess {
        executable: String,
        selected_executable: String,
        directories: Vec<String>,
    }

    fn runtime_path_matches(executable: &str, entry: &RuntimeDirectoryAccess) -> bool {
        paths_equal(executable, Path::new(&entry.selected_executable))
            || paths_equal(executable, Path::new(&entry.executable))
    }

    fn runtime_directories(record: &OwnershipRecord) -> BTreeSet<String> {
        record
            .runtime_directory_access
            .iter()
            .flat_map(|entry| entry.directories.iter().cloned())
            .collect()
    }

    fn r_installation_directories(executable: &Path) -> Result<Vec<String>> {
        if !executable.is_absolute()
            || !executable
                .file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("Rscript.exe"))
        {
            bail!("Select an absolute Rscript.exe path");
        }
        let directory = executable
            .parent()
            .context("Rscript has no parent directory")?;
        let bin = if directory
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("x64"))
        {
            directory.parent().context("Rscript has no bin directory")?
        } else {
            directory
        };
        if !bin
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("bin"))
        {
            bail!("Rscript is not in an R installation bin directory");
        }
        let home = bin.parent().context("R installation has no home")?;
        let mut directories = home
            .ancestors()
            .skip(1)
            .map(|path| path.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        directories.reverse();
        Ok(directories)
    }

    fn validate_runtime_directory_access(record: &OwnershipRecord) -> Result<()> {
        let mut paths = BTreeSet::new();
        for entry in &record.runtime_directory_access {
            if !Path::new(&entry.selected_executable).is_absolute()
                || !paths.insert(entry.executable.to_lowercase())
                || entry.directories != r_installation_directories(Path::new(&entry.executable))?
            {
                bail!("Runtime directory ownership does not match its selected interpreter");
            }
        }
        Ok(())
    }

    #[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    enum OwnershipState {
        Creating,
        Owned,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ProfileStatus {
        profile_exists: bool,
        loopback_allowed: bool,
        network_fence_ready: bool,
        owned: bool,
        ownership_state: &'static str,
        gateway_port: Option<u16>,
    }

    struct OperationLock(HANDLE);

    impl OperationLock {
        fn acquire(installation_id: &str) -> Result<Self> {
            Self::acquire_with_timeout(installation_id, INFINITE)
        }

        fn acquire_with_timeout(installation_id: &str, timeout: u32) -> Result<Self> {
            let name = wide(&format!("{OPERATION_MUTEX}.{installation_id}"));
            let handle = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }
                .context("create AppContainer operation lock")?;
            let wait = unsafe { WaitForSingleObject(handle, timeout) };
            if wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED {
                unsafe { CloseHandle(handle) }.ok();
                if wait == WAIT_TIMEOUT {
                    bail!("Windows protection configuration is changing; retry after the operation completes");
                }
                bail!("wait for AppContainer operation lock");
            }
            Ok(Self(handle))
        }
    }

    impl Drop for OperationLock {
        fn drop(&mut self) {
            unsafe {
                let _ = ReleaseMutex(self.0);
                let _ = CloseHandle(self.0);
            }
        }
    }

    fn runtime_access_guard(installation_id: &str) -> Result<OperationLock> {
        let name = wide(&format!("{OPERATION_MUTEX}.RAccess.{installation_id}"));
        let handle = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }
            .context("open R authorization lifetime guard")?;
        let acquired = unsafe { WaitForSingleObject(handle, 0) };
        if acquired == WAIT_OBJECT_0 || acquired == WAIT_ABANDONED {
            return Ok(OperationLock(handle));
        }
        unsafe { CloseHandle(handle) }.ok();
        bail!("R authorization is still active; wait before changing protected-mode resources");
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn validate_installation_id(installation_id: &str) -> Result<()> {
        if installation_id.len() != 24
            || !installation_id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            bail!("invalid installation identity");
        }
        Ok(())
    }

    fn ownership_directory(installation_id: &str, requested_root: &str) -> Result<PathBuf> {
        validate_installation_id(installation_id)?;
        let root = PathBuf::from(requested_root);
        if !root.is_absolute()
            || root.file_name().and_then(|value| value.to_str()) != Some(installation_id)
        {
            bail!("ownership root does not match this installation");
        }
        Ok(root)
    }

    fn receipt_path(ownership_root: &Path) -> PathBuf {
        ownership_root.join("receipt.json")
    }

    fn journal_path(ownership_root: &Path) -> PathBuf {
        ownership_root.join("creating.json")
    }

    fn read_record(path: &Path) -> Result<Option<OwnershipRecord>> {
        match fs::read(path) {
            Ok(bytes) => Ok(Some(
                serde_json::from_slice(strip_utf8_bom(&bytes))
                    .with_context(|| format!("read ownership record {}", path.display()))?,
            )),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
        }
    }

    fn validate_record(record: &OwnershipRecord, installation_id: &str) -> Result<()> {
        let expected_name = format!("{PROFILE_PREFIX}.{}", record.ownership_token);
        let expected_sid = sid_text(profile_sid(&record.profile_name)?.0)?;
        let descriptor = wfp_descriptor(record);
        if ![4, RECEIPT_SCHEMA, VERIFIED_JOURNAL_SCHEMA].contains(&record.schema_version)
            || record.installation_id != installation_id
            || record.profile_name != expected_name
            || record.profile_sid != expected_sid
            || record.ownership_token.is_empty()
            || record.gateway_port == 0
            || wfp::validate_keys(&descriptor).is_err()
        {
            bail!("AppContainer ownership record does not match this installation");
        }
        validate_runtime_directory_access(record)?;
        match &record.pending_runtime_access {
            Some(pending)
                if record.schema_version == VERIFIED_JOURNAL_SCHEMA
                    && record.state == OwnershipState::Creating
                    && valid_lease_id(&pending.lease_id)
                    && record
                        .runtime_directory_access
                        .iter()
                        .any(|entry| entry.executable == pending.executable) => {}
            None if record.schema_version != VERIFIED_JOURNAL_SCHEMA => {}
            _ => bail!("Invalid pending R verification journal; preserving resources"),
        }
        if record.schema_version == 4 && !record.runtime_directory_access.is_empty() {
            bail!("Legacy ownership cannot contain runtime directory grants");
        }
        Ok(())
    }

    fn wfp_descriptor(record: &OwnershipRecord) -> wfp::FenceDescriptor<'_> {
        wfp::FenceDescriptor {
            installation_id: &record.installation_id,
            ownership_token: &record.ownership_token,
            sublayer_key: &record.wfp_sublayer_key,
            filter_keys: &record.wfp_filter_keys,
            gateway_port: record.gateway_port,
        }
    }

    fn new_resource_key() -> Result<String> {
        Ok(format!("{:032x}", unsafe { CoCreateGuid() }?.to_u128()))
    }

    fn ownership_record(
        installation_id: &str,
        ownership_root: &Path,
    ) -> Result<Option<OwnershipRecord>> {
        let receipt = read_record(&receipt_path(ownership_root))?;
        let journal = read_record(&journal_path(ownership_root))?;
        if let Some(record) = &receipt {
            validate_record(record, installation_id)?;
            if record.state != OwnershipState::Owned {
                bail!("AppContainer ownership receipt has an invalid state");
            }
        }
        if let Some(record) = &journal {
            validate_record(record, installation_id)?;
            if record.state != OwnershipState::Creating {
                bail!("AppContainer creation journal has an invalid state");
            }
        }
        if let (Some(receipt), Some(journal)) = (&receipt, &journal)
            && receipt.ownership_token != journal.ownership_token
        {
            bail!("AppContainer ownership records disagree; preserving resources");
        }
        Ok(journal.or(receipt))
    }

    fn write_new_record(path: &Path, record: &OwnershipRecord) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create ownership directory {}", parent.display()))?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .with_context(|| format!("create ownership record {}", path.display()))?;
        serde_json::to_writer_pretty(&mut file, record)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    }

    fn commit_receipt(ownership_root: &Path, record: &OwnershipRecord) -> Result<()> {
        let receipt = receipt_path(ownership_root);
        if receipt.exists() && !journal_path(ownership_root).exists() {
            return Ok(());
        }
        let temporary = receipt.with_extension("json.tmp");
        if temporary.exists() {
            fs::remove_file(&temporary)
                .with_context(|| format!("remove stale receipt {}", temporary.display()))?;
        }
        write_new_record(&temporary, record)?;
        unsafe {
            MoveFileExW(
                PCWSTR(wide(&temporary.to_string_lossy()).as_ptr()),
                PCWSTR(wide(&receipt.to_string_lossy()).as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .context("commit AppContainer ownership receipt")
    }

    fn replace_journal(ownership_root: &Path, record: &OwnershipRecord) -> Result<()> {
        let journal = journal_path(ownership_root);
        if journal.exists() {
            fs::remove_file(&journal).with_context(|| {
                format!(
                    "replace AppContainer creation journal {}",
                    journal.display()
                )
            })?;
        }
        write_new_record(&journal, record)
    }

    fn allocate_gateway_port() -> Result<u16> {
        Ok(TcpListener::bind(("127.0.0.1", 0))
            .context("allocate a Notebook gateway port")?
            .local_addr()
            .context("read the allocated Notebook gateway port")?
            .port())
    }

    fn gateway_port_available(port: u16) -> bool {
        TcpListener::bind(("127.0.0.1", port)).is_ok()
    }

    struct OwnedSid(PSID);

    impl Drop for OwnedSid {
        fn drop(&mut self) {
            unsafe {
                FreeSid(self.0);
            }
        }
    }

    fn profile_sid(profile_name: &str) -> Result<OwnedSid> {
        let name = wide(profile_name);
        let sid = unsafe { DeriveAppContainerSidFromAppContainerName(PCWSTR(name.as_ptr())) }
            .context("derive AppContainer SID")?;
        Ok(OwnedSid(sid))
    }

    fn sid_text(sid: PSID) -> Result<String> {
        let mut text = PWSTR::null();
        unsafe { ConvertSidToStringSidW(sid, &mut text) }.context("format AppContainer SID")?;
        let value = unsafe { text.to_string() }.context("read AppContainer SID")?;
        unsafe {
            LocalFree(Some(HLOCAL(text.0.cast())));
        }
        Ok(value)
    }

    fn profile_exists(sid: PSID) -> Result<bool> {
        let sid_string = wide(&sid_text(sid)?);
        match unsafe { GetAppContainerFolderPath(PCWSTR(sid_string.as_ptr())) } {
            Ok(path) => {
                unsafe { CoTaskMemFree(Some(path.0.cast())) };
                Ok(true)
            }
            Err(_) => Ok(false),
        }
    }

    unsafe fn release_loopback_list(count: u32, entries: *mut SID_AND_ATTRIBUTES) {
        if entries.is_null() {
            return;
        }
        let heap = unsafe { GetProcessHeap() }.expect("process heap");
        for entry in unsafe { std::slice::from_raw_parts(entries, count as usize) } {
            if !entry.Sid.0.is_null() {
                let _ = unsafe { HeapFree(heap, HEAP_FLAGS(0), Some(entry.Sid.0)) };
            }
        }
        let _ = unsafe { HeapFree(heap, HEAP_FLAGS(0), Some(entries.cast())) };
    }

    fn loopback_entries() -> Result<(u32, *mut SID_AND_ATTRIBUTES)> {
        let mut count = 0u32;
        let mut entries = std::ptr::null_mut();
        let code = unsafe { NetworkIsolationGetAppContainerConfig(&mut count, &mut entries) };
        if code != 0 {
            bail!("read AppContainer loopback configuration: Windows error {code}");
        }
        Ok((count, entries))
    }

    fn loopback_entries_snapshot(
        count: u32,
        entries: *const SID_AND_ATTRIBUTES,
    ) -> Result<Vec<SID_AND_ATTRIBUTES>> {
        if count == 0 {
            return Ok(Vec::new());
        }
        if entries.is_null() {
            bail!("Windows returned a null AppContainer loopback configuration");
        }
        Ok(unsafe { std::slice::from_raw_parts(entries, count as usize) }.to_vec())
    }

    fn loopback_contains(sid: PSID) -> Result<bool> {
        let (count, entries) = loopback_entries()?;
        let found = loopback_entries_snapshot(count, entries)?
            .iter()
            .any(|entry| unsafe { EqualSid(entry.Sid, sid) }.is_ok());
        unsafe { release_loopback_list(count, entries) };
        Ok(found)
    }

    fn add_loopback(sid: PSID) -> Result<()> {
        let (count, entries) = loopback_entries()?;
        let mut current = loopback_entries_snapshot(count, entries)?;
        if current
            .iter()
            .any(|entry| unsafe { EqualSid(entry.Sid, sid) }.is_ok())
        {
            unsafe { release_loopback_list(count, entries) };
            return Ok(());
        }
        current.push(SID_AND_ATTRIBUTES {
            Sid: sid,
            Attributes: 0,
        });
        let code = unsafe { NetworkIsolationSetAppContainerConfig(&current) };
        unsafe { release_loopback_list(count, entries) };
        if code != 0 {
            bail!("configure AppContainer loopback access: Windows error {code}");
        }
        Ok(())
    }

    fn remove_loopback(sid: PSID) -> Result<()> {
        let (count, entries) = loopback_entries()?;
        let current = loopback_entries_snapshot(count, entries)?;
        let retained = current
            .iter()
            .copied()
            .filter(|entry| unsafe { EqualSid(entry.Sid, sid) }.is_err())
            .collect::<Vec<_>>();
        if retained.len() == current.len() {
            unsafe { release_loopback_list(count, entries) };
            return Ok(());
        }
        let code = unsafe { NetworkIsolationSetAppContainerConfig(&retained) };
        unsafe { release_loopback_list(count, entries) };
        if code != 0 {
            bail!("remove AppContainer loopback access: Windows error {code}");
        }
        Ok(())
    }

    fn process_uses_profile(process: HANDLE, sid: PSID) -> Result<bool> {
        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .context("open process token")?;
        let token = Handle(token);
        let mut returned = 0u32;
        let _ =
            unsafe { GetTokenInformation(token.0, TokenAppContainerSid, None, 0, &mut returned) };
        if returned < size_of::<TOKEN_APPCONTAINER_INFORMATION>() as u32 {
            bail!("Windows did not report an AppContainer token information size");
        }
        let mut storage = vec![0usize; (returned as usize).div_ceil(size_of::<usize>())];
        unsafe {
            GetTokenInformation(
                token.0,
                TokenAppContainerSid,
                Some(storage.as_mut_ptr().cast()),
                (storage.len() * size_of::<usize>()) as u32,
                &mut returned,
            )
        }
        .context("read process AppContainer SID")?;
        let information = unsafe { &*storage.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>() };
        if information.TokenAppContainer.0.is_null() {
            return Ok(false);
        }
        Ok(unsafe { EqualSid(information.TokenAppContainer, sid) }.is_ok())
    }

    fn process_has_enabled_capability(process: HANDLE, sid: PSID) -> Result<bool> {
        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .context("open process token")?;
        let token = Handle(token);
        let mut returned = 0u32;
        let _ = unsafe { GetTokenInformation(token.0, TokenCapabilities, None, 0, &mut returned) };
        if returned < size_of::<TOKEN_GROUPS>() as u32 {
            bail!("Windows did not report a token capabilities size");
        }
        let mut storage = vec![0usize; (returned as usize).div_ceil(size_of::<usize>())];
        unsafe {
            GetTokenInformation(
                token.0,
                TokenCapabilities,
                Some(storage.as_mut_ptr().cast()),
                (storage.len() * size_of::<usize>()) as u32,
                &mut returned,
            )
        }
        .context("read process capabilities")?;
        let groups = unsafe { &*storage.as_ptr().cast::<TOKEN_GROUPS>() };
        let entries = unsafe {
            std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize)
        };
        Ok(entries.iter().any(|entry| {
            entry.Attributes & SE_GROUP_ENABLED as u32 != 0
                && unsafe { EqualSid(entry.Sid, sid) }.is_ok()
        }))
    }

    fn stop_profile_process(process: HANDLE, pid: u32) -> Result<()> {
        let termination = unsafe { TerminateProcess(process, 1) };
        // A process can start exiting after enumeration (for example when its job closes).
        // Windows can then reject TerminateProcess before the handle becomes signaled.
        // Retain the existing wait budget and require proof from the same opened handle.
        if unsafe { WaitForSingleObject(process, 15_000) } != WAIT_OBJECT_0 {
            termination.with_context(|| format!("stop AppContainer process {pid}"))?;
            bail!("AppContainer process {pid} did not stop before removal");
        }
        Ok(())
    }

    fn stop_profile_processes(sid: PSID) -> Result<()> {
        let snapshot = Handle(
            unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
                .context("enumerate processes before removing AppContainer")?,
        );
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if unsafe { Process32FirstW(snapshot.0, &mut entry) }.is_err() {
            return Ok(());
        }
        loop {
            if let Ok(process) = unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                    false,
                    entry.th32ProcessID,
                )
            } {
                let process = Handle(process);
                if process_uses_profile(process.0, sid)? {
                    stop_profile_process(process.0, entry.th32ProcessID)?;
                }
            }
            if unsafe { Process32NextW(snapshot.0, &mut entry) }.is_err() {
                break;
            }
        }
        Ok(())
    }

    pub fn configured(installation_id: &str, requested_root: &str) -> Result<bool> {
        let root = ownership_directory(installation_id, requested_root)?;
        // ACL grants and probes do not change these records. Keep configuration reads independent
        // of that work, while retaining the same ownership/schema validation as full status.
        if ownership_record(installation_id, &root)?.is_some() {
            return Ok(true);
        }
        // Absence may be a transient gap while setup replaces a journal. Never interpret a busy
        // mutation as permission to run unprotected; confirm absence without waiting behind it.
        let _lock = OperationLock::acquire_with_timeout(installation_id, 0)?;
        Ok(ownership_record(installation_id, &root)?.is_some())
    }

    pub fn status(installation_id: &str, requested_root: &str) -> Result<()> {
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let ownership = ownership_record(installation_id, &ownership_root)?;
        let Some(record) = ownership.as_ref() else {
            println!(
                "{}",
                serde_json::to_string(&ProfileStatus {
                    profile_exists: false,
                    loopback_allowed: false,
                    network_fence_ready: false,
                    owned: false,
                    ownership_state: "unowned",
                    gateway_port: None,
                })?
            );
            return Ok(());
        };
        let sid = profile_sid(&record.profile_name)?;
        let status = ProfileStatus {
            profile_exists: profile_exists(sid.0)?,
            loopback_allowed: loopback_contains(sid.0)?,
            network_fence_ready: record.state == OwnershipState::Owned,
            owned: record.state == OwnershipState::Owned,
            ownership_state: match ownership.as_ref().map(|record| record.state) {
                Some(OwnershipState::Owned) => "owned",
                Some(OwnershipState::Creating) => "creating",
                None => "unowned",
            },
            gateway_port: Some(record.gateway_port),
        };
        println!("{}", serde_json::to_string(&status)?);
        Ok(())
    }

    pub fn prepare_setup(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        recover_acl_leases(installation_id, &ownership_root, false)?;
        let mut record = ownership_record(installation_id, &ownership_root)?;
        if record.is_none() {
            let (ownership_token, profile_name, profile_sid) = loop {
                let token = format!("{:?}", unsafe { CoCreateGuid() }?);
                let name = format!("{PROFILE_PREFIX}.{token}");
                let candidate = profile_sid(&name)?;
                if !profile_exists(candidate.0)? && !loopback_contains(candidate.0)? {
                    break (token, name, sid_text(candidate.0)?);
                }
            };
            let creating = OwnershipRecord {
                schema_version: 4,
                installation_id: installation_id.to_owned(),
                state: OwnershipState::Creating,
                profile_name,
                profile_sid,
                ownership_token,
                gateway_port: allocate_gateway_port()?,
                wfp_sublayer_key: new_resource_key()?,
                wfp_filter_keys: (0..3)
                    .map(|_| new_resource_key())
                    .collect::<Result<Vec<_>>>()?,
                runtime_directory_access: Vec::new(),
                pending_runtime_access: None,
            };
            write_new_record(&journal_path(&ownership_root), &creating)?;
            record = Some(creating);
        } else if record
            .as_ref()
            .is_some_and(|existing| !gateway_port_available(existing.gateway_port))
        {
            let mut creating = record.context("ownership record disappeared during repair")?;
            creating.state = OwnershipState::Creating;
            creating.gateway_port = allocate_gateway_port()?;
            replace_journal(&ownership_root, &creating)?;
            record = Some(creating);
        }
        record.context("ownership record disappeared during setup")?;
        Ok(())
    }

    pub fn prepare_runtime_access(
        installation_id: &str,
        requested_root: &str,
        executable: &str,
        remove: bool,
        verified: bool,
    ) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let root = ownership_directory(installation_id, requested_root)?;
        if journal_path(&root).exists() {
            bail!("Complete the pending protected-mode repair before changing runtime permissions");
        }
        let previous = ownership_record(installation_id, &root)?
            .context("Enable protected mode before authorizing an R runtime")?;
        if previous.state != OwnershipState::Owned {
            bail!("Protected-mode setup is incomplete");
        }
        let mut record = previous.clone();
        if remove {
            record
                .runtime_directory_access
                .retain(|entry| !runtime_path_matches(executable, entry));
        } else {
            if !Path::new(executable).is_absolute() {
                bail!("Select an absolute R interpreter path");
            }
            let selected_executable = executable.to_owned();
            let canonical =
                fs::canonicalize(executable).context("resolve selected R interpreter")?;
            let canonical = canonical.to_string_lossy();
            let executable = canonical
                .strip_prefix(r"\\?\")
                .unwrap_or(&canonical)
                .to_owned();
            let path = Path::new(&executable);
            if !matches!(path.components().next(), Some(std::path::Component::Prefix(prefix)) if matches!(prefix.kind(), std::path::Prefix::Disk(_)))
            {
                bail!("R runtime authorization requires a local drive path");
            }
            let directories = r_installation_directories(path)?;
            let bin = path.parent().context("Rscript parent is missing")?;
            let home = if bin
                .file_name()
                .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("x64"))
            {
                bin.parent().and_then(Path::parent)
            } else {
                bin.parent()
            }
            .context("R installation home is missing")?;
            if !home.join("etc").is_dir() || !home.join("library").is_dir() {
                bail!("Selected R installation is incomplete");
            }
            record
                .runtime_directory_access
                .retain(|entry| !paths_equal(&executable, Path::new(&entry.executable)));
            record
                .runtime_directory_access
                .push(RuntimeDirectoryAccess {
                    executable,
                    selected_executable,
                    directories,
                });
            for directory in
                runtime_directories(&record).difference(&runtime_directories(&previous))
            {
                if super::directory_access::is_granted(directory, &record.profile_sid)? {
                    bail!("Unowned directory permission exists; preserving {directory}");
                }
            }
        }
        record.schema_version = if record.runtime_directory_access.is_empty() {
            4
        } else {
            RECEIPT_SCHEMA
        };
        record.state = OwnershipState::Creating;
        if verified {
            if remove {
                bail!("Removal cannot prepare R verification");
            }
            record.schema_version = VERIFIED_JOURNAL_SCHEMA;
            record.pending_runtime_access = Some(PendingRuntimeAccess {
                executable: record
                    .runtime_directory_access
                    .last()
                    .context("R access is missing")?
                    .executable
                    .clone(),
                lease_id: new_lease_id()?,
            });
        }
        replace_journal(&root, &record)
    }

    pub fn runtime_access_status(
        installation_id: &str,
        requested_root: &str,
        executable: &str,
    ) -> Result<()> {
        let _lock = OperationLock::acquire(installation_id)?;
        let root = ownership_directory(installation_id, requested_root)?;
        if journal_path(&root).exists() {
            bail!(
                "Complete the pending protected-mode operation before changing runtime permissions"
            );
        }
        let mut authorized = false;
        let mut registered = false;
        if let Some(record) = ownership_record(installation_id, &root)? {
            if record.state == OwnershipState::Owned {
                if let Some(entry) = record
                    .runtime_directory_access
                    .iter()
                    .find(|entry| runtime_path_matches(executable, entry))
                {
                    registered = true;
                    authorized = true;
                    for path in &entry.directories {
                        if !Path::new(path).is_dir()
                            || !super::directory_access::is_granted(path, &record.profile_sid)?
                        {
                            authorized = false;
                            break;
                        }
                    }
                }
            }
        }
        println!(
            "{}",
            serde_json::json!({ "authorized": authorized, "registered": registered })
        );
        Ok(())
    }

    fn reconcile_runtime_directories(
        record: &OwnershipRecord,
        previous: Option<&OwnershipRecord>,
    ) -> Result<()> {
        let desired = runtime_directories(record);
        let previous = previous.map(runtime_directories).unwrap_or_default();
        for directory in &desired {
            super::directory_access::update(directory, &record.profile_sid, true, true)?;
        }
        for directory in previous.difference(&desired) {
            if Path::new(directory).exists() {
                super::directory_access::update(directory, &record.profile_sid, false, true)?;
            }
        }
        Ok(())
    }

    fn rollback_runtime_directories(
        record: &OwnershipRecord,
        previous: Option<&OwnershipRecord>,
    ) -> Result<()> {
        let previous_directories = previous.map(runtime_directories).unwrap_or_default();
        for directory in runtime_directories(record).difference(&previous_directories) {
            if Path::new(directory).exists() {
                super::directory_access::update(directory, &record.profile_sid, false, true)?;
            }
        }
        for directory in previous_directories {
            super::directory_access::update(&directory, &record.profile_sid, true, true)?;
        }
        Ok(())
    }

    pub fn cancel_setup(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let Some(journal) = read_record(&journal_path(&ownership_root))? else {
            return Ok(());
        };
        validate_record(&journal, installation_id)?;
        if journal.state != OwnershipState::Creating {
            bail!("AppContainer creation journal has an invalid state");
        }
        if let Some(receipt) = read_record(&receipt_path(&ownership_root))? {
            validate_record(&receipt, installation_id)?;
            if receipt.state != OwnershipState::Owned
                || receipt.ownership_token != journal.ownership_token
            {
                bail!("AppContainer ownership records disagree; preserving resources");
            }
            for path in runtime_directories(&journal).difference(&runtime_directories(&receipt)) {
                if Path::new(path).exists()
                    && super::directory_access::is_granted(path, &journal.profile_sid)?
                {
                    bail!(
                        "Runtime directory setup is partially applied; complete repair before cancellation"
                    );
                }
            }
        } else {
            let sid = profile_sid(&journal.profile_name)?;
            if loopback_contains(sid.0)? {
                bail!("AppContainer setup cancellation found installed network resources");
            }
            if profile_exists(sid.0)? {
                let name = wide(&journal.profile_name);
                unsafe { DeleteAppContainerProfile(PCWSTR(name.as_ptr())) }
                    .context("delete cancelled AppContainer profile")?;
            }
        }
        refresh_owned_runtime_acl_snapshots(installation_id, &ownership_root)?;
        fs::remove_file(journal_path(&ownership_root))
            .context("cancel AppContainer setup repair")?;
        Ok(())
    }

    fn rollback_verified_runtime_access(
        installation_id: &str,
        root: &Path,
        record: &OwnershipRecord,
        previous: Option<&OwnershipRecord>,
    ) -> Result<()> {
        let pending = record
            .pending_runtime_access
            .as_ref()
            .context("Missing R verification journal")?;
        if read_acl_state(installation_id, root)?.is_some_and(|state| {
            state.leases.iter().any(|lease| {
                lease.lease_id == pending.lease_id && process_is_running(lease.owner_process_id)
            })
        }) {
            bail!("Stop the owned R verification process before repairing its permissions");
        }
        recover_acl_leases(installation_id, root, false)?;
        rollback_runtime_directories(record, previous)?;
        refresh_owned_runtime_acl_snapshots(installation_id, root)?;
        fs::remove_file(journal_path(root)).context("remove rolled-back R verification journal")
    }

    fn verification_pipe_name(ticket: &str) -> Result<String> {
        if ticket.len() != 64 || !ticket.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            bail!("Invalid R verification pipe identity");
        }
        Ok(format!(r"\\.\pipe\LOCAL\OpenScience.RAccess.{ticket}"))
    }

    fn process_user_sid(process: HANDLE) -> Result<String> {
        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }
            .context("open verifier token")?;
        let token = Handle(token);
        let mut bytes = 0;
        let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut bytes) };
        if bytes < size_of::<TOKEN_USER>() as u32 {
            bail!("Invalid verifier token size");
        }
        let mut storage = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        unsafe {
            GetTokenInformation(
                token.0,
                TokenUser,
                Some(storage.as_mut_ptr().cast()),
                (storage.len() * size_of::<usize>()) as u32,
                &mut bytes,
            )
        }
        .context("read verifier user")?;
        sid_text(unsafe { &*storage.as_ptr().cast::<TOKEN_USER>() }.User.Sid)
    }

    fn create_verification_pipe(ticket: &str, verifier: HANDLE) -> Result<fs::File> {
        let name = wide(&verification_pipe_name(ticket)?);
        // Do not inherit the default pipe ACL (which includes Everyone). The intended user can
        // connect even when UAC was answered with a different administrator account.
        let sddl = wide(&format!(
            "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{})",
            process_user_sid(verifier)?
        ));
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .context("create verifier pipe security")?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        let pipe = unsafe {
            CreateNamedPipeW(
                PCWSTR(name.as_ptr()),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                256,
                256,
                0,
                Some(&attributes),
            )
        };
        unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
        if pipe.is_invalid() {
            return Err(windows::core::Error::from_thread().into());
        }
        Ok(unsafe { fs::File::from_raw_handle(pipe.0) })
    }

    fn pipe_handle(pipe: &fs::File) -> HANDLE {
        HANDLE(pipe.as_raw_handle())
    }

    fn read_verification_message(
        pipe: &mut fs::File,
        mut alive: impl FnMut() -> bool,
    ) -> Result<String> {
        let started = Instant::now();
        let mut message = Vec::new();
        loop {
            if !alive() || started.elapsed() > Duration::from_secs(45) {
                bail!("R verification peer exited or timed out");
            }
            let mut available = 0;
            unsafe { PeekNamedPipe(pipe_handle(pipe), None, 0, None, Some(&mut available), None) }
                .context("read R verification connection")?;
            if available > 0 {
                let mut byte = [0];
                pipe.read_exact(&mut byte)
                    .context("read R verification result")?;
                if byte[0] == b'\n' {
                    return String::from_utf8(message).context("invalid verification response");
                }
                message.push(byte[0]);
                if message.len() > 16 {
                    bail!("Oversized R verification response");
                }
            } else {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    fn process_alive(process: HANDLE) -> bool {
        unsafe { WaitForSingleObject(process, 0) == WAIT_TIMEOUT }
    }

    pub fn authorize_runtime_access(
        installation_id: &str,
        requested_root: &str,
        ticket: &str,
        verifier_pid: u32,
        owner_pid: u32,
    ) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let verifier = Handle(
            unsafe {
                OpenProcess(
                    PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE,
                    false,
                    verifier_pid,
                )
            }
            .context("open exact R verifier process")?,
        );
        let owner = Handle(
            unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, owner_pid) }
                .context("open R authorization owner")?,
        );
        let mut pipe = create_verification_pipe(ticket, verifier.0)?;
        let started = Instant::now();
        loop {
            let connected = unsafe { ConnectNamedPipe(pipe_handle(&pipe), None) };
            if connected.is_ok()
                || connected
                    .as_ref()
                    .is_err_and(|e| e.code() == ERROR_PIPE_CONNECTED.to_hresult())
            {
                break;
            }
            if !process_alive(verifier.0)
                || !process_alive(owner.0)
                || started.elapsed() > Duration::from_secs(15)
            {
                bail!("R verifier did not connect");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let mut actual_pid = 0;
        unsafe { GetNamedPipeClientProcessId(pipe_handle(&pipe), &mut actual_pid) }
            .context("identify R verifier")?;
        if actual_pid != verifier_pid {
            bail!("Unexpected R verification client");
        }
        let lock = OperationLock::acquire(installation_id)?;
        let root = ownership_directory(installation_id, requested_root)?;
        let record =
            ownership_record(installation_id, &root)?.context("Missing R access journal")?;
        record
            .pending_runtime_access
            .as_ref()
            .context("R access was not prepared for verification")?;
        let previous =
            read_record(&receipt_path(&root))?.context("Missing previous owned receipt")?;
        validate_record(&previous, installation_id)?;
        let applied = reconcile_runtime_directories(&record, Some(&previous));
        drop(lock);
        let verified = applied.and_then(|()| {
            pipe.write_all(b"ready\n").context("notify R verifier")?;
            if read_verification_message(&mut pipe, || {
                process_alive(owner.0) && process_alive(verifier.0)
            })? != "commit"
            {
                bail!("R protocol verification failed; new access was rolled back");
            }
            Ok(())
        });
        complete_runtime_verification(
            installation_id,
            &root,
            record,
            &previous,
            verified,
            verifier.0,
            owner.0,
        )?;
        pipe.write_all(b"committed\n")
            .context("acknowledge verified R access")?;
        Ok(())
    }

    fn complete_runtime_verification(
        installation_id: &str,
        root: &Path,
        record: OwnershipRecord,
        previous: &OwnershipRecord,
        verified: Result<()>,
        verifier: HANDLE,
        owner: HANDLE,
    ) -> Result<()> {
        let pending = record
            .pending_runtime_access
            .as_ref()
            .context("Missing R verification journal")?;
        let _lock = OperationLock::acquire(installation_id)?;
        let current =
            ownership_record(installation_id, &root)?.context("R access journal disappeared")?;
        if current.pending_runtime_access.as_ref() != Some(pending) {
            bail!("R access transaction changed; preserving ownership records");
        }
        let verified = verified.and_then(|()| {
            if !process_alive(owner) || !process_alive(verifier) {
                bail!("R verification was cancelled before authorization committed");
            }
            if read_acl_state(installation_id, root)?.is_some_and(|state| {
                state
                    .leases
                    .iter()
                    .any(|lease| lease.lease_id == pending.lease_id)
            }) {
                bail!("R verifier has not released its filesystem lease");
            }
            Ok(())
        });
        if let Err(error) = verified {
            // Stop the exact authenticated verifier (and its Job) before recovering its lease.
            if process_alive(verifier) {
                unsafe { TerminateProcess(verifier, 1) }.context("stop failed R verifier")?;
                unsafe { WaitForSingleObject(verifier, INFINITE) };
            }
            return match rollback_verified_runtime_access(
                installation_id,
                &root,
                &record,
                Some(&previous),
            ) {
                Ok(()) => Err(error),
                Err(rollback) => {
                    Err(error.context(format!("R access rollback also failed: {rollback:#}")))
                }
            };
        }
        let mut owned = record;
        owned.pending_runtime_access = None;
        owned.schema_version = RECEIPT_SCHEMA;
        owned.state = OwnershipState::Owned;
        refresh_owned_runtime_acl_snapshots(installation_id, root)?;
        commit_receipt(&root, &owned)?;
        fs::remove_file(journal_path(&root)).context("finish verified R access")?;
        Ok(())
    }

    const R_VERIFICATION_SCRIPT: &str = "stopifnot(requireNamespace(\"jsonlite\", quietly=TRUE)); normalizePath(.libPaths(), mustWork=TRUE); cat(\"OPEN_SCIENCE_R_ACCESS_OK\")";

    fn run_completed_r_probe(run: impl FnOnce(std::io::PipeWriter) -> Result<u32>) -> Result<u32> {
        let (mut reader, writer) = std::io::pipe().context("create R verification output pipe")?;
        let output = std::thread::spawn(move || -> std::io::Result<Vec<u8>> {
            let mut tail = Vec::new();
            let mut buffer = [0; 4096];
            loop {
                let count = reader.read(&mut buffer)?;
                if count == 0 {
                    return Ok(tail);
                }
                tail.extend_from_slice(&buffer[..count]);
                if tail.len() > 1024 * 1024 {
                    tail.drain(..tail.len() - 1024 * 1024);
                }
            }
        });
        let result = run(writer);
        let stdout = output
            .join()
            .map_err(|_| anyhow::anyhow!("R output reader failed"))??;
        if matches!(result, Ok(0))
            && !stdout
                .windows(b"OPEN_SCIENCE_R_ACCESS_OK".len())
                .any(|window| window == b"OPEN_SCIENCE_R_ACCESS_OK")
        {
            bail!("R protocol verification exited without its completion marker");
        }
        result
    }

    fn validate_runtime_verification(
        pending: &PendingRuntimeAccess,
        spec: &LaunchSpec,
    ) -> Result<()> {
        let executable =
            fs::canonicalize(&spec.executable).context("resolve R verification executable")?;
        let executable = executable.to_string_lossy();
        let executable = executable.strip_prefix(r"\\?\").unwrap_or(&executable);
        if !paths_equal(&pending.executable, Path::new(executable))
            || spec.verbatim_arguments
            || spec.arguments != ["--vanilla", "-e", R_VERIFICATION_SCRIPT]
        {
            bail!(
                "Only the fixed selected R protocol verification is admitted during authorization"
            );
        }
        Ok(())
    }

    pub fn verify_runtime_access(
        installation_id: &str,
        requested_root: &str,
        ticket: &str,
        owner_pid: u32,
        spec: LaunchSpec,
    ) -> Result<u32> {
        let name = wide(&verification_pipe_name(ticket)?);
        let owner = Handle(
            unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, owner_pid) }
                .context("open R verification owner")?,
        );
        let mut pipe = loop {
            // UAC waits for a person, not a protocol deadline. Cancellation terminates this
            // verifier; a closed initiating app must also end the wait without leaving an orphan.
            if !process_alive(owner.0) {
                bail!("R authorization owner exited");
            }
            if let Ok(handle) = unsafe {
                CreateFileW(
                    PCWSTR(name.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_MODE(0),
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            } {
                break unsafe { fs::File::from_raw_handle(handle.0) };
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        if read_verification_message(&mut pipe, || process_alive(owner.0))? != "ready" {
            bail!("Invalid R authorization readiness");
        }
        let result = (|| -> Result<u32> {
            let lock = OperationLock::acquire(installation_id)?;
            let root = ownership_directory(installation_id, requested_root)?;
            recover_acl_leases(installation_id, &root, false)?;
            let record = ownership_record(installation_id, &root)?
                .context("Missing R verification journal")?;
            let pending = record
                .pending_runtime_access
                .as_ref()
                .context("R access is not awaiting verification")?;
            validate_runtime_verification(pending, &spec)?;
            let capability_name = command_capability_name(installation_id, &pending.lease_id);
            let mut capability = CommandCapability::new(capability_name)?;
            let sid = profile_sid(&record.profile_name)?;
            let mut lease = AclLease::acquire(
                installation_id,
                &root,
                pending.lease_id.clone(),
                &capability,
                &spec,
            )?;
            let result = run_completed_r_probe(|writer| {
                let stdout = HANDLE(writer.as_raw_handle());
                unsafe { SetHandleInformation(stdout, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
                    .context("inherit R verification output")?;
                launch_child(&spec, sid.0, &mut capability, lock, 20_000, Some(stdout))
            });
            lease.release()?;
            result
        })();
        let passed = matches!(result, Ok(0));
        pipe.write_all(if passed { b"commit\n" } else { b"rollback\n" })
            .context("return R verification result")?;
        if passed {
            if read_verification_message(&mut pipe, || process_alive(owner.0))? != "committed" {
                bail!("R authorization was not committed");
            }
        }
        result
    }

    pub fn setup_network(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let record = ownership_record(installation_id, &ownership_root)?
            .context("prepare AppContainer setup before configuring network resources")?;
        let previous = read_record(&receipt_path(&ownership_root))?;
        if let Some(previous) = &previous {
            validate_record(previous, installation_id)?;
        }
        // A crashed verifier must never be promoted by the generic protected-mode repair path.
        if record.pending_runtime_access.is_some() {
            let previous = previous
                .as_ref()
                .context("Previous R ownership receipt is missing; preserving journal")?;
            return rollback_verified_runtime_access(
                installation_id,
                &ownership_root,
                &record,
                Some(previous),
            );
        }
        let sid = profile_sid(&record.profile_name)?;
        if !profile_exists(sid.0)? {
            let name = wide(&record.profile_name);
            let display = wide("Open-Science Notebook");
            let description = wide("Local Notebook process isolation profile");
            let created = unsafe {
                CreateAppContainerProfile(
                    PCWSTR(name.as_ptr()),
                    PCWSTR(display.as_ptr()),
                    PCWSTR(description.as_ptr()),
                    None,
                )
            }
            .context("create AppContainer profile")?;
            unsafe {
                FreeSid(created);
            }
        }
        let loopback_was_present = loopback_contains(sid.0)?;
        let install_result = (|| -> Result<()> {
            wfp::install(&wfp_descriptor(&record), sid.0)?;
            add_loopback(sid.0)?;
            reconcile_runtime_directories(&record, previous.as_ref())?;
            refresh_owned_runtime_acl_snapshots(installation_id, &ownership_root)?;
            let mut owned = record.clone();
            owned.state = OwnershipState::Owned;
            commit_receipt(&ownership_root, &owned)?;
            Ok(())
        })();
        if let Err(error) = install_result {
            let rollback = (|| -> Result<()> {
                rollback_runtime_directories(&record, previous.as_ref())?;
                refresh_owned_runtime_acl_snapshots(installation_id, &ownership_root)?;
                if !loopback_was_present {
                    remove_loopback(sid.0)?;
                }
                if let Some(previous) = previous.as_ref() {
                    wfp::install(&wfp_descriptor(previous), sid.0)?;
                    commit_receipt(&ownership_root, previous)?;
                } else {
                    wfp::remove(&wfp_descriptor(&record))?;
                    match fs::remove_file(receipt_path(&ownership_root)) {
                        Ok(()) => {}
                        Err(remove_error)
                            if remove_error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(remove_error) => return Err(remove_error.into()),
                    }
                }
                Ok(())
            })();
            return match rollback {
                Ok(()) => Err(error),
                Err(rollback_error) => Err(error.context(format!(
                    "rollback Windows protected-mode setup also failed: {rollback_error:#}"
                ))),
            };
        }
        Ok(())
    }

    pub fn finish_setup(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let record = read_record(&receipt_path(&ownership_root))?
            .context("AppContainer setup ownership receipt is missing")?;
        validate_record(&record, installation_id)?;
        let sid = profile_sid(&record.profile_name)?;
        if record.state != OwnershipState::Owned
            || !profile_exists(sid.0)?
            || !loopback_contains(sid.0)?
        {
            bail!("AppContainer setup is incomplete");
        }
        let journal = journal_path(&ownership_root);
        if journal.exists() {
            let creating =
                read_record(&journal)?.context("AppContainer setup journal is missing")?;
            validate_record(&creating, installation_id)?;
            if creating.pending_runtime_access.is_some() {
                bail!("R access verification has not committed; preserving pending journal");
            }
            if creating.ownership_token != record.ownership_token {
                bail!("AppContainer ownership records disagree; preserving resources");
            }
            fs::remove_file(&journal).context("remove completed AppContainer creation journal")?;
        }
        Ok(())
    }

    pub fn prepare_remove(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let Some(record) = ownership_record(installation_id, &ownership_root)? else {
            recover_acl_leases(installation_id, &ownership_root, true)?;
            return Ok(());
        };
        let sid = profile_sid(&record.profile_name)?;
        stop_profile_processes(sid.0)?;
        recover_acl_leases(installation_id, &ownership_root, true)?;
        Ok(())
    }

    pub fn remove_network(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let Some(record) = ownership_record(installation_id, &ownership_root)? else {
            return Ok(());
        };
        let sid = profile_sid(&record.profile_name)?;
        stop_profile_processes(sid.0)?;
        let mut directories = runtime_directories(&record);
        if let Some(previous) = read_record(&receipt_path(&ownership_root))? {
            validate_record(&previous, installation_id)?;
            directories.extend(runtime_directories(&previous));
        }
        for path in directories {
            if Path::new(&path).exists() {
                super::directory_access::update(&path, &record.profile_sid, false, true)?;
            }
        }
        wfp::remove(&wfp_descriptor(&record))?;
        if let Err(error) = remove_loopback(sid.0) {
            return match wfp::install(&wfp_descriptor(&record), sid.0) {
                Ok(()) => Err(error),
                Err(rollback_error) => Err(error.context(format!(
                    "restore Windows Filtering Platform fence after loopback removal failed: {rollback_error:#}"
                ))),
            };
        }
        recover_acl_leases(installation_id, &ownership_root, true)?;
        if profile_exists(sid.0)? {
            let name = wide(&record.profile_name);
            unsafe { DeleteAppContainerProfile(PCWSTR(name.as_ptr())) }
                .context("delete AppContainer profile")?;
        }
        if profile_exists(sid.0)? {
            bail!("AppContainer removal is incomplete");
        }
        for path in [
            receipt_path(&ownership_root),
            journal_path(&ownership_root),
            receipt_path(&ownership_root).with_extension("json.tmp"),
        ] {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(error).with_context(|| format!("remove {}", path.display()));
                }
            }
        }
        Ok(())
    }

    pub fn finish_remove(installation_id: &str, requested_root: &str) -> Result<()> {
        let _transaction = runtime_access_guard(installation_id)?;
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        let Some(_record) = ownership_record(installation_id, &ownership_root)? else {
            recover_acl_leases(installation_id, &ownership_root, true)?;
            return Ok(());
        };
        bail!("AppContainer removal is incomplete")
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclSnapshot {
        path: String,
        dacl_sddl: String,
        dacl_protected: bool,
        dacl_auto_inherited: bool,
        dacl_auto_inherit_requested: bool,
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclLeaseGrant {
        path: String,
        access: AclGrant,
        protected_boundary: bool,
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclLeaseRecord {
        schema_version: u32,
        installation_id: String,
        lease_id: String,
        owner_process_id: u32,
        capability_name: String,
        capability_sid: String,
        grants: Vec<AclLeaseGrant>,
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclState {
        schema_version: u32,
        installation_id: String,
        snapshots: Vec<AclSnapshot>,
        leases: Vec<AclLeaseRecord>,
        #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
        restricted_writes: BTreeSet<(String, String)>,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclLeaseInspectionReceipt {
        path: String,
        lease_id: String,
        owner_process_id: u32,
        owner_process_running: bool,
        capability_name: String,
        capability_sid: String,
        grants: Vec<AclLeaseGrant>,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct AclLeaseInspection {
        installation_id: String,
        ownership_root: String,
        acl_state_present: bool,
        receipts: Vec<AclLeaseInspectionReceipt>,
    }

    struct AclLease {
        installation_id: String,
        ownership_root: PathBuf,
        record: AclLeaseRecord,
        released: bool,
    }

    struct LocalAllocation(*mut std::ffi::c_void);

    impl Drop for LocalAllocation {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(Some(HLOCAL(self.0)));
                }
            }
        }
    }

    struct CommandCapability {
        name: String,
        entries: Vec<SID_AND_ATTRIBUTES>,
        group_sids: *mut PSID,
        capability_sids: *mut PSID,
    }

    impl CommandCapability {
        fn new(name_text: String) -> Result<Self> {
            let name = wide(&name_text);
            let mut group_sids: *mut PSID = std::ptr::null_mut();
            let mut group_count = 0u32;
            let mut capability_sids: *mut PSID = std::ptr::null_mut();
            let mut capability_count = 0u32;
            unsafe {
                DeriveCapabilitySidsFromName(
                    PCWSTR(name.as_ptr()),
                    &mut group_sids,
                    &mut group_count,
                    &mut capability_sids,
                    &mut capability_count,
                )
            }
            .context("derive command filesystem capability")?;
            if capability_sids.is_null() || capability_count == 0 {
                bail!("Windows did not derive a command filesystem capability");
            }
            let sid = unsafe { *capability_sids };
            Ok(Self {
                name: name_text,
                entries: vec![SID_AND_ATTRIBUTES {
                    Sid: sid,
                    Attributes: SE_GROUP_ENABLED as u32,
                }],
                group_sids,
                capability_sids,
            })
        }

        fn sid(&self) -> PSID {
            self.entries[0].Sid
        }

        fn name(&self) -> &str {
            &self.name
        }
    }

    impl Drop for CommandCapability {
        fn drop(&mut self) {
            unsafe {
                if !self.group_sids.is_null() {
                    let _ = LocalFree(Some(HLOCAL(self.group_sids.cast())));
                }
                if !self.capability_sids.is_null() {
                    let _ = LocalFree(Some(HLOCAL(self.capability_sids.cast())));
                }
            }
        }
    }

    fn new_lease_id() -> Result<String> {
        Ok(format!("{:?}", unsafe { CoCreateGuid() }?)
            .chars()
            .filter(|character| character.is_ascii_alphanumeric() || *character == '-')
            .collect())
    }

    fn acl_directory(ownership_root: &Path) -> PathBuf {
        ownership_root.join("acl-leases")
    }

    fn acl_state_path(ownership_root: &Path) -> PathBuf {
        ownership_root.join("acl-state.json")
    }

    fn write_acl_record(path: &Path, record: &AclLeaseRecord) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .context("create ACL lease directory")?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .context("write ACL lease record")?;
        serde_json::to_writer_pretty(&mut file, record)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    }

    fn read_acl_state(installation_id: &str, ownership_root: &Path) -> Result<Option<AclState>> {
        let path = acl_state_path(ownership_root);
        let state = match fs::read(&path) {
            Ok(bytes) => {
                serde_json::from_slice(strip_utf8_bom(&bytes)).context("parse ACL state")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).context("read ACL state"),
        };
        validate_acl_state(&state, installation_id)?;
        Ok(Some(state))
    }

    fn read_acl_lease_receipts(
        installation_id: &str,
        ownership_root: &Path,
    ) -> Result<BTreeMap<String, (PathBuf, AclLeaseRecord)>> {
        let directory = acl_directory(ownership_root);
        let mut receipts = BTreeMap::new();
        match fs::read_dir(&directory) {
            Ok(entries) => {
                for entry in entries {
                    let path = entry?.path();
                    if path.extension().and_then(|value| value.to_str()) != Some("json") {
                        continue;
                    }
                    let record: AclLeaseRecord =
                        serde_json::from_slice(&fs::read(&path).context("read ACL lease")?)
                            .context("parse ACL lease")?;
                    validate_acl_record(&path, &record, installation_id)?;
                    receipts.insert(record.lease_id.clone(), (path, record));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("read ACL lease directory"),
        }
        Ok(receipts)
    }

    fn inspect_acl_leases_data(
        installation_id: &str,
        requested_root: &str,
    ) -> Result<AclLeaseInspection> {
        let _lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        // Read-only inspection deliberately validates a present state file but does not create a
        // replacement when it is missing. The receipt remains the only evidence of the lease.
        let acl_state_present = match read_acl_state(installation_id, &ownership_root)? {
            Some(_) => true,
            None => false,
        };
        let receipts = read_acl_lease_receipts(installation_id, &ownership_root)?
            .into_values()
            .map(|(path, record)| AclLeaseInspectionReceipt {
                path: path.to_string_lossy().into_owned(),
                lease_id: record.lease_id,
                owner_process_id: record.owner_process_id,
                owner_process_running: process_is_running(record.owner_process_id),
                capability_name: record.capability_name,
                capability_sid: record.capability_sid,
                grants: record.grants,
            })
            .collect();
        Ok(AclLeaseInspection {
            installation_id: installation_id.to_owned(),
            ownership_root: ownership_root.to_string_lossy().into_owned(),
            acl_state_present,
            receipts,
        })
    }

    pub fn inspect_acl_leases(installation_id: &str, requested_root: &str) -> Result<()> {
        println!(
            "{}",
            serde_json::to_string(&inspect_acl_leases_data(installation_id, requested_root)?)?
        );
        Ok(())
    }

    fn write_acl_state(ownership_root: &Path, state: &AclState) -> Result<()> {
        let path = acl_state_path(ownership_root);
        let temporary = path.with_extension("json.tmp");
        let mut remove_state = state.snapshots.is_empty() && state.leases.is_empty();
        if remove_state {
            // Empty state still records an interrupted cleanup while a receipt remains.
            // Keep it durable until receipt deletion succeeds, so retry can recover.
            match fs::read_dir(acl_directory(ownership_root)) {
                Ok(entries) => {
                    for entry in entries {
                        if entry
                            .context("inspect ACL lease receipt")?
                            .path()
                            .extension()
                            .is_some_and(|extension| extension == "json")
                        {
                            remove_state = false;
                            break;
                        }
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error).context("inspect ACL lease directory"),
            }
        }
        if remove_state {
            for candidate in [&temporary, &path] {
                match fs::remove_file(candidate) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(error).context("remove ACL state");
                    }
                }
            }
            return Ok(());
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .context("create ACL state directory")?;
        }
        match fs::remove_file(&temporary) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(error).context("remove stale ACL state");
            }
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .context("write ACL state")?;
        serde_json::to_writer_pretty(&mut file, state)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&temporary, &path).context("commit ACL state")
    }

    fn process_is_running(process_id: u32) -> bool {
        let Ok(process) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, process_id) }) else {
            return false;
        };
        let process = Handle(process);
        (unsafe { WaitForSingleObject(process.0, 0) }) == WAIT_TIMEOUT
    }

    fn appcontainer_reads_without_capability(path: &str) -> bool {
        [
            "WINDIR",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
        ]
        .iter()
        .filter_map(|name| std::env::var_os(name))
        .map(PathBuf::from)
        .any(|root| path_is_within(path, &root))
    }

    // Check without changing permissions or creating an ACL recovery snapshot. An incidental
    // PATH entry may be readable/executable by the user but owned by an administrator. Keep
    // PATH unchanged: existing AppContainer access still works, and tool lookup order is stable.
    fn can_grant_optional_read_root(path: &str) -> bool {
        let name = wide(path);
        match unsafe {
            CreateFileW(
                PCWSTR(name.as_ptr()),
                WRITE_DAC.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                None,
            )
        } {
            Ok(handle) => {
                drop(Handle(handle));
                true
            }
            // No permission or recovery state has changed. Unavailable network/removable
            // paths are optional too; required roots and actual ACL mutations still fail closed.
            Err(_) => false,
        }
    }

    fn win32_code(error: &windows::core::Error) -> u32 {
        let code = error.code().0 as u32;
        if code & 0xffff_0000 == 0x8007_0000 {
            code & 0xffff
        } else {
            code
        }
    }

    fn io_win32_code(error: &std::io::Error) -> Option<u32> {
        error.raw_os_error().map(|code| code as u32)
    }

    fn windows_acl_failure(
        error: &windows::core::Error,
        path: &str,
        access: &str,
        stage: &str,
        message: &str,
    ) -> AclFailure {
        let code = win32_code(error);
        AclFailure::new(
            super::acl_error_marker(code),
            path,
            access,
            stage,
            message,
            "Choose a local NTFS folder that this account can manage, or ask its owner to grant permission.",
        )
        .with_win32_code(code)
    }

    fn io_acl_failure(
        error: &std::io::Error,
        path: &str,
        access: &str,
        stage: &str,
        message: &str,
    ) -> AclFailure {
        let failure = AclFailure::new(
            error
                .raw_os_error()
                .map(|code| super::acl_error_marker(code as u32))
                .unwrap_or("WINDOWS_ACL_OPERATION_FAILED"),
            path,
            access,
            stage,
            message,
            "Choose a local NTFS folder that exists and is accessible to this account.",
        );
        match io_win32_code(error) {
            Some(code) => failure.with_win32_code(code),
            None => failure,
        }
    }

    fn reject_network_or_hosted_volume(path: &str, access: &str, stage: &str) -> Result<()> {
        if is_unc_path(path) {
            return Err(acl_failure(
                "WINDOWS_ACL_NETWORK_PATH_UNSUPPORTED",
                path,
                access,
                stage,
                "Network shares cannot be protected by a local command ACL lease.",
                "Copy the data to a local NTFS folder and choose that folder instead.",
            ));
        }

        let name = wide(path);
        let mut volume = [0u16; 32_768];
        unsafe { GetVolumePathNameW(PCWSTR(name.as_ptr()), &mut volume) }.map_err(|error| {
            windows_acl_failure(
                &error,
                path,
                access,
                stage,
                "Windows could not resolve the filesystem volume.",
            )
        })?;
        if unsafe { GetDriveTypeW(PCWSTR(volume.as_ptr())) } == 4 {
            return Err(acl_failure(
                "WINDOWS_ACL_NETWORK_TARGET_UNSUPPORTED",
                path,
                access,
                stage,
                "Mapped network drives cannot be protected by a local command ACL lease.",
                "Choose a folder on a local NTFS volume instead.",
            ));
        }

        let mut filesystem = [0u16; 32];
        unsafe {
            GetVolumeInformationW(
                PCWSTR(volume.as_ptr()),
                None,
                None,
                None,
                None,
                Some(&mut filesystem),
            )
        }
        .map_err(|error| {
            windows_acl_failure(
                &error,
                path,
                access,
                stage,
                "Windows could not identify the filesystem type.",
            )
        })?;
        let length = filesystem
            .iter()
            .position(|value| *value == 0)
            .unwrap_or(filesystem.len());
        let filesystem = String::from_utf16_lossy(&filesystem[..length]);
        if filesystem.eq_ignore_ascii_case("FAT")
            || filesystem.eq_ignore_ascii_case("FAT32")
            || filesystem.eq_ignore_ascii_case("EXFAT")
        {
            return Err(acl_failure(
                "WINDOWS_ACL_VOLUME_UNSUPPORTED",
                path,
                access,
                stage,
                format!("{filesystem} does not provide Windows discretionary ACLs."),
                "Choose a folder on a local NTFS volume instead.",
            ));
        }
        Ok(())
    }

    fn reject_reparse_points(path: &Path, access: &str, stage: &str) -> Result<()> {
        let mut ancestors = Vec::new();
        let mut current = Some(path);
        while let Some(candidate) = current {
            ancestors.push(candidate);
            current = candidate.parent().filter(|parent| *parent != candidate);
        }
        for candidate in ancestors.into_iter().rev() {
            if !candidate.exists() {
                continue;
            }
            let metadata = fs::symlink_metadata(candidate).map_err(|error| {
                io_acl_failure(
                    &error,
                    &candidate.to_string_lossy(),
                    access,
                    stage,
                    "Windows could not inspect a filesystem path component.",
                )
            })?;
            if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                return Err(acl_failure(
                    "WINDOWS_ACL_REPARSE_POINT_UNSUPPORTED",
                    candidate.to_string_lossy(),
                    access,
                    stage,
                    "A path component is a reparse point and could redirect access outside the selected folder.",
                    "Choose a physical NTFS folder instead of a junction, mount point, or symbolic link.",
                ));
            }
        }
        Ok(())
    }

    fn validate_requested_path_identity(
        path: &str,
        requested_path: Option<&str>,
        access: &str,
    ) -> Result<()> {
        let Some(requested_path) = requested_path else {
            return Ok(());
        };
        reject_reparse_points(Path::new(requested_path), access, "requested-path")?;
        let requested = fs::canonicalize(requested_path).map_err(|error| {
            io_acl_failure(
                &error,
                requested_path,
                access,
                "requested-path",
                "Windows could not resolve the selected folder.",
            )
        })?;
        let resolved = fs::canonicalize(path).map_err(|error| {
            io_acl_failure(
                &error,
                path,
                access,
                "requested-path",
                "Windows could not resolve the selected folder's canonical path.",
            )
        })?;
        if normalize_acl_path(&requested) != normalize_acl_path(&resolved) {
            return Err(acl_failure(
                "WINDOWS_ACL_PATH_IDENTITY_CHANGED",
                requested_path,
                access,
                "requested-path",
                format!("The selected path resolves to a different folder: {path}"),
                "Choose the resolved folder directly instead of a junction, mount point, or symbolic link.",
            ));
        }
        Ok(())
    }

    fn normalize_acl_path(path: &Path) -> String {
        let mut value = path.to_string_lossy().replace('/', "\\").to_lowercase();
        for prefix in ["\\\\?\\", "\\??\\"] {
            if let Some(rest) = value.strip_prefix(prefix) {
                value = rest.to_owned();
                break;
            }
        }
        while value.ends_with('\\') && value.len() > 3 {
            value.pop();
        }
        value
    }

    fn inspect_acl_target(path: &str, access: &str, stage: &str) -> Result<(fs::Metadata, bool)> {
        let name = wide(path);
        let handle = unsafe {
            CreateFileW(
                PCWSTR(name.as_ptr()),
                WRITE_DAC.0 | READ_CONTROL.0 | FILE_READ_ATTRIBUTES.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                None,
            )
        }
        .map_err(|error| {
            windows_acl_failure(
                &error,
                path,
                access,
                stage,
                "The current user cannot read and change this path's DACL.",
            )
        })?;
        let _handle = Handle(handle);
        let metadata = fs::symlink_metadata(path).map_err(|error| {
            io_acl_failure(
                &error,
                path,
                access,
                stage,
                "Windows could not inspect the selected filesystem object.",
            )
        })?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(acl_failure(
                "WINDOWS_ACL_REPARSE_POINT_UNSUPPORTED",
                path,
                access,
                stage,
                "The selected path is a reparse point and could redirect access outside its folder.",
                "Choose a physical NTFS folder instead of a junction, mount point, or symbolic link.",
            ));
        }
        let snapshot = capture_acl_snapshot(path).map_err(|error| -> anyhow::Error {
            let code = error
                .chain()
                .find_map(|cause| cause.downcast_ref::<windows::core::Error>())
                .map(win32_code)
                .or_else(|| {
                    error
                        .chain()
                        .find_map(|cause| cause.downcast_ref::<std::io::Error>())
                        .and_then(io_win32_code)
                });
            let failure = AclFailure::new(
                code.map(super::acl_error_marker)
                    .unwrap_or("WINDOWS_ACL_OPERATION_FAILED"),
                path,
                access,
                stage,
                "Windows could not read the path's DACL.",
                "Choose a local NTFS folder whose DACL this account can read.",
            );
            match code {
                Some(code) => failure.with_win32_code(code).into(),
                None => failure.into(),
            }
        })?;
        Ok((metadata, snapshot.dacl_protected))
    }

    fn validate_affected_descendants(
        root: &Path,
        access: &str,
        state: Option<&AclState>,
        planned_paths: &BTreeSet<String>,
    ) -> Result<()> {
        let mut pending = fs::read_dir(root)
            .map_err(|error| {
                io_acl_failure(
                    &error,
                    &root.to_string_lossy(),
                    access,
                    "descendant",
                    "Windows could not enumerate the selected folder.",
                )
            })?
            .map(|entry| entry.map(|entry| entry.path()))
            .collect::<std::io::Result<Vec<_>>>()
            .map_err(|error| {
                io_acl_failure(
                    &error,
                    &root.to_string_lossy(),
                    access,
                    "descendant",
                    "Windows could not enumerate the selected folder.",
                )
            })?;
        while let Some(candidate) = pending.pop() {
            let path = candidate.to_string_lossy();
            // Explicit protected boundaries are checked separately using their planned access.
            if planned_paths.contains(&normalize_acl_path(&candidate)) {
                continue;
            }
            let (metadata, dacl_protected) = inspect_acl_target(&path, access, "descendant")?;
            if dacl_protected {
                if state.is_some_and(|state| {
                    state.snapshots.iter().any(|snapshot| {
                        paths_equal(&snapshot.path, &candidate) && !snapshot.dacl_protected
                    }) && state.leases.iter().any(|lease| {
                        lease.grants.iter().any(|grant| {
                            paths_equal(&grant.path, &candidate)
                                && (grant.access == AclGrant::ReadOnlyDirectory
                                    || grant.protected_boundary)
                        })
                    })
                }) {
                    // The original DACL allowed inheritance, but an active lease protects it.
                    // Do not guess whether an external edit also occurred while it was leased.
                    return Err(acl_failure(
                        "WINDOWS_ACL_PREFLIGHT_ACTIVE_LEASE",
                        path.as_ref(),
                        access,
                        "active-lease",
                        "A Notebook ACL lease protects this directory, whose original DACL allowed inheritance.",
                        "Finish or stop the related task and retry. If no task is running, repair Notebook protection in Settings before retrying.",
                    ));
                }
                return Err(acl_failure(
                    "WINDOWS_ACL_DESCENDANT_DACL_PROTECTED",
                    path.as_ref(),
                    access,
                    "descendant",
                    "A protected descendant would not receive the selected folder's inherited access.",
                    "Enable inheritance on that descendant or choose a folder without protected descendants.",
                ));
            }
            if !metadata.is_dir() {
                continue;
            }
            let entries = fs::read_dir(&candidate).map_err(|error| {
                io_acl_failure(
                    &error,
                    &path,
                    access,
                    "descendant",
                    "Windows could not enumerate a descendant folder.",
                )
            })?;
            for entry in entries {
                pending.push(
                    entry
                        .map_err(|error| {
                            io_acl_failure(
                                &error,
                                &path,
                                access,
                                "descendant",
                                "Windows could not enumerate a descendant folder.",
                            )
                        })?
                        .path(),
                );
            }
        }
        Ok(())
    }

    fn validate_acl_plan_path(
        path: &str,
        access: &str,
        stage: &str,
        recursive: bool,
        state: Option<&AclState>,
        planned_paths: &BTreeSet<String>,
    ) -> Result<()> {
        reject_reparse_points(Path::new(path), access, stage)?;
        inspect_acl_target(path, access, stage)?;
        // Every planned object must have both a readable DACL and FILE_WRITE_DAC. The target's own
        // protection is expected and can be preserved; protected descendants cannot inherit the
        // tree grant and are rejected during the recursive walk.
        if recursive {
            validate_affected_descendants(Path::new(path), access, state, planned_paths)?;
        }
        Ok(())
    }

    fn require_absolute_acl_path(path: &str, label: &str) -> Result<()> {
        if !Path::new(path).is_absolute() {
            bail!("ACL preflight {label} must be absolute: {path}");
        }
        Ok(())
    }

    fn preflight_launch_spec(spec: &AclPreflightSpec) -> Result<LaunchSpec> {
        require_absolute_acl_path(&spec.path, "path")?;
        if spec.access != "ro" && spec.access != "rw" {
            bail!("ACL preflight access must be ro or rw");
        }
        if let Some(requested_path) = &spec.requested_path {
            require_absolute_acl_path(requested_path, "requestedPath")?;
        }
        if let Some(filesystem) = &spec.filesystem {
            for (label, roots) in [
                ("readOnlyRoots", &filesystem.read_only_roots),
                ("readWriteRoots", &filesystem.read_write_roots),
                ("deniedReadRoots", &filesystem.denied_read_roots),
                ("deniedWriteRoots", &filesystem.denied_write_roots),
            ] {
                for root in roots {
                    require_absolute_acl_path(root, label)?;
                }
            }
        }
        let mut launch = LaunchSpec {
            executable: String::new(),
            arguments: Vec::new(),
            verbatim_arguments: false,
            cwd: String::new(),
            read_only_roots: (spec.access == "ro")
                .then(|| spec.path.clone())
                .into_iter()
                .collect(),
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: Vec::new(),
            read_write_roots: (spec.access == "rw")
                .then(|| spec.path.clone())
                .into_iter()
                .collect(),
            denied_read_roots: Vec::new(),
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };
        if let Some(filesystem) = &spec.filesystem {
            launch.read_only_roots = filesystem.read_only_roots.clone();
            launch.read_write_roots = filesystem.read_write_roots.clone();
            launch.denied_read_roots = filesystem.denied_read_roots.clone();
            launch.denied_write_roots = filesystem.denied_write_roots.clone();
        }
        Ok(launch)
    }

    fn validate_supported_path(path: &str, access: &str) -> Result<()> {
        reject_network_or_hosted_volume(path, access, "target")?;
        reject_reparse_points(Path::new(path), access, "target")
    }

    fn preflight_requires_traversal_grant(path: &str, access: AclGrant) -> bool {
        access != AclGrant::ReadOnlyDirectory
            || (!parent_acl_grant_is_system_boundary(path)
                && !appcontainer_reads_without_capability(path))
    }

    fn preflight_scope_requires_descendants(scope: AclPreflightScope, access: AclGrant) -> bool {
        // Traversal-only grants never need a descendant walk, and the per-command re-check asks
        // for 'target' scope so a large granted folder is not re-enumerated on every launch.
        scope == AclPreflightScope::Tree && access != AclGrant::ReadOnlyDirectory
    }

    fn preflight_failure(error: &anyhow::Error, spec: &AclPreflightSpec) -> AclFailure {
        if let Some(failure) = error
            .chain()
            .find_map(|cause| cause.downcast_ref::<AclFailure>())
        {
            return failure.clone();
        }
        let failure = AclFailure::new(
            "WINDOWS_ACL_OPERATION_FAILED",
            &spec.path,
            &spec.access,
            "preflight",
            format!("Windows ACL preflight failed: {error:#}"),
            "Choose an existing local NTFS folder with a DACL this account can manage.",
        );
        let code = error
            .chain()
            .find_map(|cause| cause.downcast_ref::<std::io::Error>())
            .and_then(io_win32_code)
            .or_else(|| {
                error
                    .chain()
                    .find_map(|cause| cause.downcast_ref::<windows::core::Error>())
                    .map(win32_code)
            });
        match code {
            Some(code) => failure.with_win32_code(code),
            None => failure,
        }
    }

    pub fn preflight_filesystem_acls(
        installation_id: &str,
        requested_root: &str,
        request: &AclPreflightSpec,
    ) -> AclPreflightResponse {
        let result = (|| -> Result<()> {
            let _lock = OperationLock::acquire_with_timeout(installation_id, 5_000).map_err(|_| {
                acl_failure(
                    "WINDOWS_ACL_PREFLIGHT_BUSY",
                    &request.path,
                    &request.access,
                    "configured",
                    "Windows protection setup is still changing, so the folder could not be validated.",
                    "Wait for protection setup to finish and select the folder again.",
                )
            })?;
            let ownership_root = ownership_directory(installation_id, requested_root)?;
            let Some(record) = ownership_record(installation_id, &ownership_root)? else {
                return Err(acl_failure(
                    "WINDOWS_ACL_PROTECTION_NOT_CONFIGURED",
                    &request.path,
                    &request.access,
                    "configured",
                    "Windows protected mode is not configured.",
                    "Prepare Notebook protection in Settings, or continue in standard mode.",
                ));
            };
            if record.state != OwnershipState::Owned {
                return Err(acl_failure(
                    "WINDOWS_ACL_PROTECTION_NOT_CONFIGURED",
                    &request.path,
                    &request.access,
                    "configured",
                    "Windows protected mode setup is incomplete.",
                    "Finish Notebook protection setup in Settings and retry.",
                ));
            }
            let spec = preflight_launch_spec(request)?;
            validate_supported_path(&request.path, &request.access)?;
            validate_requested_path_identity(
                &request.path,
                request.requested_path.as_deref(),
                &request.access,
            )?;
            let mut grants = required_command_acl_grants(&spec)?;
            grants.retain(|path, access| preflight_requires_traversal_grant(path, *access));
            let state = read_acl_state(installation_id, &ownership_root)?;
            let planned_paths = grants
                .keys()
                .map(|path| normalize_acl_path(Path::new(path)))
                .collect();
            for (path, grant) in grants {
                // Validate the full policy, but inspect only this selected tree and its ancestors.
                if !path_is_within(&path, Path::new(&request.path))
                    && !path_is_within(&request.path, Path::new(&path))
                {
                    continue;
                }
                let recursive = preflight_scope_requires_descendants(request.scope, grant);
                validate_acl_plan_path(
                    &path,
                    &request.access,
                    if grant == AclGrant::ReadOnlyDirectory {
                        "parent-traversal"
                    } else {
                        "target"
                    },
                    recursive,
                    state.as_ref(),
                    &planned_paths,
                )?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => AclPreflightResponse {
                ok: true,
                error: None,
            },
            Err(error) => AclPreflightResponse {
                ok: false,
                error: Some(preflight_failure(&error, request)),
            },
        }
    }

    fn validate_denied_roots(spec: &LaunchSpec) -> Result<()> {
        for denied in &spec.denied_read_roots {
            if appcontainer_reads_without_capability(denied)
                || spec
                    .read_only_roots
                    .iter()
                    .chain(&spec.read_write_roots)
                    .any(|granted| {
                        path_is_within(denied, Path::new(granted))
                            || path_is_within(granted, Path::new(denied))
                    })
            {
                return Err(acl_failure(
                    "WINDOWS_ACL_POLICY_CONFLICT",
                    denied,
                    if spec.read_write_roots.iter().any(|root| {
                        path_is_within(denied, Path::new(root))
                            || path_is_within(root, Path::new(denied))
                    }) {
                        "rw"
                    } else {
                        "ro"
                    },
                    "policy-plan",
                    "Windows AppContainer cannot enforce a denied read root overlapping an allowed root.",
                    "Choose a data folder that does not overlap protected application directories.",
                ));
            }
        }
        for denied in &spec.denied_write_roots {
            // Equal roots are downgraded to ReadOnlyTree by the planner; only a strict ancestor
            // would re-grant writes inside the protected subtree.
            if spec.read_write_roots.iter().any(|root| {
                !paths_equal(root, Path::new(denied)) && path_is_within(root, Path::new(denied))
            }) {
                return Err(acl_failure(
                    "WINDOWS_ACL_POLICY_CONFLICT",
                    denied,
                    "rw",
                    "policy-plan",
                    "A denied write root cannot contain a writable root.",
                    "Choose a writable folder outside the protected directory, or request read-only access.",
                ));
            }
        }
        Ok(())
    }

    fn serialize_dacl(dacl: *const ACL) -> Result<String> {
        let mut descriptor = SECURITY_DESCRIPTOR::default();
        let descriptor_ptr = PSECURITY_DESCRIPTOR(
            (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast::<std::ffi::c_void>(),
        );
        unsafe {
            InitializeSecurityDescriptor(descriptor_ptr, SECURITY_DESCRIPTOR_REVISION)
                .context("initialize ACL snapshot")?;
            SetSecurityDescriptorDacl(descriptor_ptr, true, Some(dacl), false)
                .context("attach DACL snapshot")?;
        }
        let mut sddl = PWSTR::null();
        unsafe {
            ConvertSecurityDescriptorToStringSecurityDescriptorW(
                descriptor_ptr,
                SDDL_REVISION_1,
                DACL_SECURITY_INFORMATION,
                &mut sddl,
                None,
            )
        }
        .context("serialize filesystem ACL")?;
        let _sddl = LocalAllocation(sddl.0.cast());
        unsafe { sddl.to_string() }.context("read serialized filesystem ACL")
    }

    fn serialize_explicit_dacl(dacl: *const ACL) -> Result<String> {
        let mut information = ACL_SIZE_INFORMATION::default();
        unsafe {
            GetAclInformation(
                dacl,
                (&mut information as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .context("inspect filesystem ACL")?;

        let word_count = (information.AclBytesInUse as usize).div_ceil(size_of::<usize>());
        let mut storage = vec![0usize; word_count.max(1)];
        let explicit = storage.as_mut_ptr().cast::<ACL>();
        unsafe {
            InitializeAcl(
                explicit,
                (storage.len() * size_of::<usize>()) as u32,
                ACL_REVISION_DS,
            )
        }
        .context("initialize explicit filesystem ACL")?;
        for index in 0..information.AceCount {
            let mut ace = std::ptr::null_mut();
            unsafe { GetAce(dacl, index, &mut ace) }.context("read filesystem ACE")?;
            let header = unsafe { &*ace.cast::<ACE_HEADER>() };
            if header.AceFlags & INHERITED_ACE.0 as u8 == 0 {
                unsafe {
                    AddAce(
                        explicit,
                        ACL_REVISION_DS,
                        u32::MAX,
                        ace,
                        header.AceSize as u32,
                    )
                }
                .context("copy explicit filesystem ACE")?;
            }
        }
        serialize_dacl(explicit)
    }

    fn capture_acl_snapshot(path: &str) -> Result<AclSnapshot> {
        let path_wide = wide(path);
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path_wide.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut descriptor,
            )
        }
        .ok()
        .context("read filesystem ACL")?;
        let _descriptor = LocalAllocation(descriptor.0);

        let mut dacl_present = BOOL::default();
        let mut dacl = std::ptr::null_mut();
        let mut dacl_defaulted = BOOL::default();
        unsafe {
            GetSecurityDescriptorDacl(
                descriptor,
                &mut dacl_present,
                &mut dacl,
                &mut dacl_defaulted,
            )
        }
        .context("read filesystem DACL")?;
        if !dacl_present.as_bool() || dacl.is_null() {
            bail!("WINDOWS_ACL_OPERATION_FAILED: filesystem ACL has no concrete DACL");
        }
        let mut control = 0u16;
        let mut revision = 0u32;
        unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) }
            .context("read filesystem ACL inheritance")?;
        let dacl_protected = control & SE_DACL_PROTECTED.0 != 0;
        let dacl_sddl = if dacl_protected {
            serialize_dacl(dacl.cast_const())?
        } else {
            serialize_explicit_dacl(dacl.cast_const())?
        };
        Ok(AclSnapshot {
            path: path.to_owned(),
            dacl_sddl,
            dacl_protected,
            dacl_auto_inherited: control & SE_DACL_AUTO_INHERITED.0 != 0,
            dacl_auto_inherit_requested: control & SE_DACL_AUTO_INHERIT_REQ.0 != 0,
        })
    }

    fn restore_acl_snapshot(snapshot: &AclSnapshot) -> Result<()> {
        if !Path::new(&snapshot.path).exists() {
            return Ok(());
        }
        let current = capture_acl_snapshot(&snapshot.path)?;
        restore_acl_snapshot_if_needed(snapshot, &current, || {
            restore_acl_snapshot_unchecked(snapshot)?;
            let deadline = Instant::now() + ACL_RESTORE_VERIFY_TIMEOUT;
            loop {
                if capture_acl_snapshot(&snapshot.path)? == *snapshot {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    bail!(
                        "WINDOWS_ACL_OPERATION_FAILED: exact ACL restoration could not be verified"
                    );
                }
                // Windows may finish propagating inherited ACEs after SetFileSecurityW returns.
                // Keep the existing fail-closed behavior, but allow that bounded propagation
                // window to settle before treating the restoration as incomplete.
                std::thread::sleep(Duration::from_millis(50));
            }
        })
    }

    fn restore_acl_snapshot_if_needed(
        snapshot: &AclSnapshot,
        current: &AclSnapshot,
        restore: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        if current == snapshot {
            return Ok(());
        }
        restore()
    }

    fn acl_entries(dacl: *const ACL) -> Result<Vec<Vec<u8>>> {
        if dacl.is_null() {
            bail!("WINDOWS_ACL_OPERATION_FAILED: filesystem ACL has no concrete DACL");
        }
        let mut information = ACL_SIZE_INFORMATION::default();
        unsafe {
            GetAclInformation(
                dacl,
                (&mut information as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .context("inspect restoration ACL")?;
        let mut entries = Vec::new();
        for index in 0..information.AceCount {
            let mut ace = std::ptr::null_mut();
            unsafe { GetAce(dacl, index, &mut ace) }.context("read restoration ACE")?;
            let header = unsafe { &*ace.cast::<ACE_HEADER>() };
            entries.push(
                unsafe { std::slice::from_raw_parts(ace.cast::<u8>(), header.AceSize as usize) }
                    .to_vec(),
            );
        }
        Ok(entries)
    }

    fn inherited_acl_entries(path: &str) -> Result<Vec<Vec<u8>>> {
        use windows::Win32::Security::{
            CreatePrivateObjectSecurityEx, DestroyPrivateObjectSecurity, GENERIC_MAPPING,
            GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, SEF_AVOID_OWNER_CHECK,
            SEF_AVOID_PRIVILEGE_CHECK, SEF_DACL_AUTO_INHERIT,
        };
        use windows::Win32::Storage::FileSystem::{FILE_ALL_ACCESS, FILE_GENERIC_WRITE};

        let parent = Path::new(path)
            .parent()
            .context("ACL restoration target has no parent")?;
        let parent_name = wide(&parent.to_string_lossy());
        let name = wide(path);
        let mut parent_descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(parent_name.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut parent_descriptor,
            )
        }
        .ok()
        .context("read parent ACL for restoration")?;
        let _parent = LocalAllocation(parent_descriptor.0);
        // Preserve this object's owner/group for CREATOR_OWNER/CREATOR_GROUP mapping.
        // Do not copy its temporarily protected DACL into the computed descriptor.
        let mut creator = PSECURITY_DESCRIPTOR::default();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(name.as_ptr()),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION,
                None,
                None,
                None,
                None,
                &mut creator,
            )
        }
        .ok()
        .context("read ACL restoration owner and group")?;
        let _creator = LocalAllocation(creator.0);
        let mapping = GENERIC_MAPPING {
            GenericRead: FILE_GENERIC_READ.0,
            GenericWrite: FILE_GENERIC_WRITE.0,
            GenericExecute: FILE_GENERIC_EXECUTE.0,
            GenericAll: FILE_ALL_ACCESS.0,
        };
        let mut inherited = PSECURITY_DESCRIPTOR::default();
        // Calculate in memory with Windows' inheritance rules; this does not change
        // permissions or require a privileged token.
        unsafe {
            CreatePrivateObjectSecurityEx(
                Some(parent_descriptor),
                Some(creator),
                &mut inherited,
                None,
                Path::new(path).is_dir(),
                SEF_DACL_AUTO_INHERIT | SEF_AVOID_OWNER_CHECK | SEF_AVOID_PRIVILEGE_CHECK,
                None,
                &mapping,
            )
        }
        .context("calculate inherited ACL for restoration")?;
        let result = (|| {
            let mut present = BOOL::default();
            let mut defaulted = BOOL::default();
            let mut dacl = std::ptr::null_mut();
            unsafe { GetSecurityDescriptorDacl(inherited, &mut present, &mut dacl, &mut defaulted) }?;
            Ok(acl_entries(dacl)?
                .into_iter()
                .filter(|entry| entry[1] & INHERITED_ACE.0 as u8 != 0)
                .collect())
        })();
        unsafe { DestroyPrivateObjectSecurity(&inherited) }.context("release calculated ACL")?;
        result
    }

    fn restore_acl_snapshot_unchecked(snapshot: &AclSnapshot) -> Result<()> {
        let sddl = wide(&snapshot.dacl_sddl);
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .context("parse saved filesystem ACL")?;
        let _descriptor = LocalAllocation(descriptor.0);

        let mut dacl_present = BOOL::default();
        let mut dacl = std::ptr::null_mut();
        let mut dacl_defaulted = BOOL::default();
        unsafe {
            GetSecurityDescriptorDacl(
                descriptor,
                &mut dacl_present,
                &mut dacl,
                &mut dacl_defaulted,
            )
        }
        .context("read saved filesystem ACL")?;
        let saved_entries = acl_entries(dacl)?;
        let path = wide(&snapshot.path);
        let mut current_descriptor = PSECURITY_DESCRIPTOR::default();
        let mut current_dacl = std::ptr::null_mut();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut current_dacl),
                None,
                &mut current_descriptor,
            )
        }
        .ok()
        .context("read current restoration ACL")?;
        let _current_descriptor = LocalAllocation(current_descriptor.0);
        let current_entries = acl_entries(current_dacl)?;
        // Ancestor traversal changes only non-inheriting ACEs. Re-propagating an unchanged
        // inheritable ACL visits unrelated descendants and rewrites their inheritance controls.
        let inheritable = |entries: &[Vec<u8>], include_inherited: bool| -> Vec<Vec<u8>> {
            entries
                .iter()
                .filter(|entry| {
                    entry[1] & (OBJECT_INHERIT_ACE.0 | CONTAINER_INHERIT_ACE.0) as u8 != 0
                        && (include_inherited || entry[1] & INHERITED_ACE.0 as u8 == 0)
                })
                .map(|entry| {
                    let mut inherited = entry.clone();
                    // This comparison selects propagation only. The original ACE bytes, including
                    // INHERITED_ACE, are restored below without normalization.
                    inherited[1] &= !(INHERITED_ACE.0 as u8);
                    inherited
                })
                .collect()
        };
        let mut current_control = 0u16;
        let mut revision = 0u32;
        unsafe { GetSecurityDescriptorControl(current_descriptor, &mut current_control, &mut revision) }
            .context("read restoration ACL inheritance")?;
        // A temporary traversal boundary can block an ancestor's grant revocation.
        // Re-enabling inheritance must refresh these inherited ACEs from the parent,
        // even when this directory's own inheritable entries have not changed.
        let restore_inheritance = !snapshot.dacl_protected
            && current_control & SE_DACL_PROTECTED.0 != 0
            && inherited_acl_entries(&snapshot.path)?
                != current_entries.iter()
                    .filter(|entry| entry[1] & INHERITED_ACE.0 as u8 != 0)
                    .cloned().collect::<Vec<_>>();
        let propagate = restore_inheritance
            || inheritable(&saved_entries, true)
                != inheritable(&current_entries, snapshot.dacl_protected);
        let inheritance = if snapshot.dacl_protected {
            PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            UNPROTECTED_DACL_SECURITY_INFORMATION
        };
        let information = OBJECT_SECURITY_INFORMATION(DACL_SECURITY_INFORMATION.0 | inheritance.0);
        if propagate {
            unsafe {
                SetNamedSecurityInfoW(
                    PCWSTR(path.as_ptr()),
                    SE_FILE_OBJECT,
                    information,
                    None,
                    None,
                    dacl_present.as_bool().then_some(dacl.cast_const()),
                    None,
                )
            }
            .ok()
            .context("restore filesystem ACL")?;
        }

        let mut restored_descriptor = PSECURITY_DESCRIPTOR::default();
        let mut restored_dacl = std::ptr::null_mut();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(path.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut restored_dacl),
                None,
                &mut restored_descriptor,
            )
        }
        .ok()
        .context("read restored filesystem ACL")?;
        let _restored_descriptor = LocalAllocation(restored_descriptor.0);
        // Protected snapshots contain the full DACL, including inherited ACE markers. For an
        // unprotected snapshot retain the current inherited entries and restore its saved explicit
        // entries. SetNamedSecurityInfoW can erase inherited markers on protected DACLs, so never
        // use its normalized output as the source for those saved entries.
        let mut entries = saved_entries;
        if !snapshot.dacl_protected {
            entries.extend(
                acl_entries(restored_dacl)?
                    .into_iter()
                    .filter(|entry| entry[1] & INHERITED_ACE.0 as u8 != 0),
            );
        }
        let length = size_of::<ACL>() + entries.iter().map(Vec::len).sum::<usize>();
        let mut storage = vec![0usize; length.div_ceil(size_of::<usize>())];
        let target = storage.as_mut_ptr().cast::<ACL>();
        unsafe {
            InitializeAcl(
                target,
                (storage.len() * size_of::<usize>()) as u32,
                ACL_REVISION_DS,
            )
        }
        .context("initialize restored ACL")?;
        for entry in entries {
            unsafe {
                AddAce(
                    target,
                    ACL_REVISION_DS,
                    u32::MAX,
                    entry.as_ptr().cast(),
                    entry.len() as u32,
                )
            }
            .context("restore saved ACE")?;
        }
        let mut updated = SECURITY_DESCRIPTOR::default();
        let updated_ptr = PSECURITY_DESCRIPTOR((&mut updated as *mut SECURITY_DESCRIPTOR).cast());
        unsafe {
            InitializeSecurityDescriptor(updated_ptr, SECURITY_DESCRIPTOR_REVISION)?;
            SetSecurityDescriptorDacl(updated_ptr, true, Some(target), false)?;
        }
        let auto_inherit_mask = SECURITY_DESCRIPTOR_CONTROL(
            SE_DACL_AUTO_INHERITED.0 | SE_DACL_AUTO_INHERIT_REQ.0 | SE_DACL_PROTECTED.0,
        );
        let mut auto_inherit_bits = if snapshot.dacl_protected {
            SE_DACL_PROTECTED.0
        } else {
            0
        };
        if snapshot.dacl_auto_inherited {
            // SetFileSecurityW consumes the request bit to retain AUTO_INHERITED, including
            // on protected DACLs where /inheritancelevel:e would change the protection policy.
            auto_inherit_bits |= SE_DACL_AUTO_INHERITED.0 | SE_DACL_AUTO_INHERIT_REQ.0;
        }
        if snapshot.dacl_auto_inherit_requested {
            auto_inherit_bits |= SE_DACL_AUTO_INHERIT_REQ.0;
        }
        unsafe {
            SetSecurityDescriptorControl(
                updated_ptr,
                auto_inherit_mask,
                SECURITY_DESCRIPTOR_CONTROL(auto_inherit_bits),
            )
        }
        .context("restore filesystem ACL control")?;
        unsafe {
            SetFileSecurityW(
                PCWSTR(path.as_ptr()),
                DACL_SECURITY_INFORMATION,
                updated_ptr,
            )
        }
        .ok()
        .context("commit filesystem ACL control")?;
        Ok(())
    }

    #[cfg(test)]
    fn run_icacls(path: &str, arguments: &[&str], action: &str) -> Result<()> {
        let output = Command::new("icacls.exe")
            .arg(path)
            .args(arguments)
            .output()
            .with_context(|| format!("start icacls to {action}"))?;
        if output.status.success() {
            return Ok(());
        }
        let marker = super::icacls_error_marker(output.status.code())
            .map(|value| format!("{value}: "))
            .unwrap_or_default();
        // icacls localizes stderr. The status code is the stable Win32 boundary; never expose or
        // parse localized text, and keep profile paths out of the default diagnostic payload.
        bail!("{marker}ACL operation failed")
    }

    // Command leases use the same Unicode-wide Win32 boundary as ACL snapshot/restore. The
    // mutation is built from the current DACL so unrelated ACEs and inherited entries survive.
    fn update_command_acl_native(
        path: &str,
        identity: &str,
        grant: Option<AclGrant>,
        protect: bool,
    ) -> Result<()> {
        if !Path::new(path).exists() {
            bail!(
                "{}: ACL target is missing",
                super::WINDOWS_ACL_TARGET_MISSING_MARKER
            );
        }
        let name = wide(path);
        let sid_name = wide(identity);
        let mut sid = PSID::default();
        unsafe { ConvertStringSidToSidW(PCWSTR(sid_name.as_ptr()), &mut sid) }
            .context("parse ACL capability identity")?;
        let _sid = LocalAllocation(sid.0);
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let mut dacl = std::ptr::null_mut();
        unsafe {
            GetNamedSecurityInfoW(
                PCWSTR(name.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut dacl),
                None,
                &mut descriptor,
            )
        }
        .ok()
        .map_err(|error| {
            anyhow::anyhow!(
                "{}: read command ACL",
                super::acl_error_marker(error.code().0 as u32)
            )
        })?;
        let _descriptor = LocalAllocation(descriptor.0);
        let mut original_control = 0u16;
        let mut revision = 0u32;
        unsafe { GetSecurityDescriptorControl(descriptor, &mut original_control, &mut revision) }
            .context("read command ACL inheritance")?;
        if dacl.is_null() {
            bail!(
                "{}: command ACL has no concrete DACL",
                super::WINDOWS_ACL_OPERATION_FAILED_MARKER
            );
        }
        let mut info = ACL_SIZE_INFORMATION::default();
        unsafe {
            GetAclInformation(
                dacl,
                (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .context("read command ACL entries")?;
        let mut non_inheriting = matches!(grant, Some(AclGrant::ReadOnlyDirectory));
        let mut aces = Vec::new();
        for index in 0..info.AceCount {
            let mut ace = std::ptr::null_mut();
            unsafe { GetAce(dacl, index, &mut ace) }?;
            let ace = std::ptr::NonNull::new(ace).context("Windows returned a null command ACE")?;
            let header = unsafe { ace.cast::<ACE_HEADER>().as_ref() };
            if (header.AceSize as usize) < size_of::<ACE_HEADER>() {
                bail!(
                    "{}: invalid command ACL entry",
                    super::WINDOWS_ACL_OPERATION_FAILED_MARKER
                );
            }
            let owned_mask = if header.AceType <= 1
                && (header.AceSize as usize) >= size_of::<ACCESS_ALLOWED_ACE>()
            {
                let entry = unsafe { ace.cast::<ACCESS_ALLOWED_ACE>().as_ref() };
                let entry_sid = PSID((&entry.SidStart as *const u32).cast_mut().cast());
                unsafe { EqualSid(sid, entry_sid) }
                    .is_ok()
                    .then_some(entry.Mask)
            } else {
                None
            };
            let matches_identity = owned_mask.is_some();
            if matches_identity && header.AceFlags & INHERITED_ACE.0 as u8 == 0 {
                if owned_mask == Some(DIRECTORY_TRAVERSAL_ACCESS) {
                    non_inheriting = true;
                }
                continue;
            }
            aces.push(unsafe {
                std::slice::from_raw_parts(ace.cast::<u8>().as_ptr(), header.AceSize as usize)
                    .to_vec()
            });
        }
        let is_directory = Path::new(path).is_dir();
        let (mask, flags) = match grant {
            Some(AclGrant::ReadOnlyDirectory) => (DIRECTORY_TRAVERSAL_ACCESS, 0),
            Some(AclGrant::ReadOnlyTree) => (
                // Runtime trees contain executable images, DLLs and command shims. Preserve
                // icacls RX semantics: read-only forbids writes, not execution/traversal.
                FILE_GENERIC_READ.0 | FILE_GENERIC_EXECUTE.0,
                if is_directory {
                    OBJECT_INHERIT_ACE.0 | CONTAINER_INHERIT_ACE.0
                } else {
                    0
                },
            ),
            Some(AclGrant::ModifyTree) => (
                0x0013_01bf,
                if is_directory {
                    OBJECT_INHERIT_ACE.0 | CONTAINER_INHERIT_ACE.0
                } else {
                    0
                },
            ),
            None => (0, 0),
        };
        let extra = grant
            .is_some()
            .then(|| size_of::<ACCESS_ALLOWED_ACE>() + unsafe { GetLengthSid(sid) } as usize)
            .unwrap_or(0);
        let mut storage =
            vec![0usize; (info.AclBytesInUse as usize + extra).div_ceil(size_of::<usize>())];
        let target = storage.as_mut_ptr().cast::<ACL>();
        unsafe {
            InitializeAcl(
                target,
                (storage.len() * size_of::<usize>()) as u32,
                ACL_REVISION_DS,
            )
        }?;
        let mut inserted = grant.is_none();
        for ace in &aces {
            if !inserted && ace[1] & INHERITED_ACE.0 as u8 != 0 {
                unsafe {
                    AddAccessAllowedAceEx(target, ACL_REVISION_DS, ACE_FLAGS(flags), mask, sid)
                }?;
                inserted = true;
            }
            unsafe {
                AddAce(
                    target,
                    ACL_REVISION_DS,
                    u32::MAX,
                    ace.as_ptr().cast(),
                    ace.len() as u32,
                )
            }?;
        }
        if !inserted {
            unsafe { AddAccessAllowedAceEx(target, ACL_REVISION_DS, ACE_FLAGS(flags), mask, sid) }?;
        }
        if !protect && !non_inheriting {
            unsafe {
                SetNamedSecurityInfoW(
                    PCWSTR(name.as_ptr()),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    None,
                    None,
                    Some(target.cast_const()),
                    None,
                )
            }
            .ok()
            .map_err(|error| {
                anyhow::anyhow!(
                    "{}: write command ACL",
                    super::acl_error_marker(error.code().0 as u32)
                )
            })?;
            return Ok(());
        }

        // SetFileSecurityW performs a direct directory DACL update. Preserve the original
        // inheritance control bits so Windows does not recalculate or propagate the ACL into
        // descendants while adding an ancestor-only traversal grant.
        let mut updated = SECURITY_DESCRIPTOR::default();
        let updated_ptr = PSECURITY_DESCRIPTOR(
            (&mut updated as *mut SECURITY_DESCRIPTOR).cast::<std::ffi::c_void>(),
        );
        unsafe {
            InitializeSecurityDescriptor(updated_ptr, SECURITY_DESCRIPTOR_REVISION)
                .context("initialize command ACL")?;
            SetSecurityDescriptorDacl(
                updated_ptr,
                true,
                Some(target),
                original_control & SE_DACL_DEFAULTED.0 != 0,
            )
            .context("attach command ACL")?;
            let mask = SE_DACL_AUTO_INHERITED.0 | SE_DACL_AUTO_INHERIT_REQ.0 | SE_DACL_PROTECTED.0;
            let inheritance_request = if original_control & SE_DACL_AUTO_INHERITED.0 != 0 {
                SE_DACL_AUTO_INHERIT_REQ.0
            } else {
                0
            };
            let mut control_bits = original_control & mask;
            if protect || non_inheriting {
                control_bits |= SE_DACL_PROTECTED.0;
            }
            SetSecurityDescriptorControl(
                updated_ptr,
                SECURITY_DESCRIPTOR_CONTROL(mask),
                SECURITY_DESCRIPTOR_CONTROL(control_bits | inheritance_request),
            )
            .context("preserve command ACL inheritance")?;
            if SetFileSecurityW(
                PCWSTR(name.as_ptr()),
                DACL_SECURITY_INFORMATION,
                updated_ptr,
            )
            .as_bool()
            {
                Ok(())
            } else {
                SetNamedSecurityInfoW(
                    PCWSTR(name.as_ptr()),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    None,
                    None,
                    Some(target.cast_const()),
                    None,
                )
                .ok()
            }
        }
        .map_err(|error| {
            anyhow::anyhow!(
                "{}: write command ACL",
                super::acl_error_marker(error.code().0 as u32)
            )
        })?;
        Ok(())
    }

    fn is_protected_write_boundary(spec: &LaunchSpec, path: &str) -> bool {
        spec.denied_write_roots
            .iter()
            .any(|denied| paths_equal(denied, Path::new(path)))
            && spec.read_write_roots.iter().any(|root| {
                path_is_within(path, Path::new(root)) && !paths_equal(path, Path::new(root))
            })
    }

    fn validate_acl_record_data(record: &AclLeaseRecord, installation_id: &str) -> Result<()> {
        let expected_name = command_capability_name(installation_id, &record.lease_id);
        let mut paths = BTreeSet::new();
        if ![LEGACY_ACL_LEASE_SCHEMA, ACL_LEASE_SCHEMA].contains(&record.schema_version)
            || record.installation_id != installation_id
            || !valid_lease_id(&record.lease_id)
            || record.owner_process_id == 0
            || record.capability_name != expected_name
            || record.grants.iter().any(|grant| {
                !Path::new(&grant.path).is_absolute() || !paths.insert(grant.path.to_lowercase())
            })
        {
            bail!("ACL lease record does not belong to this installation");
        }
        let expected_capability = CommandCapability::new(expected_name)?;
        if record.capability_sid != sid_text(expected_capability.sid())? {
            bail!("ACL lease record does not belong to this installation");
        }
        Ok(())
    }

    fn validate_acl_record(
        path: &Path,
        record: &AclLeaseRecord,
        installation_id: &str,
    ) -> Result<()> {
        validate_acl_record_data(record, installation_id)?;
        if path.file_name().and_then(|value| value.to_str())
            != Some(&format!("{}.json", record.lease_id))
        {
            bail!("ACL lease record does not belong to this installation");
        }
        Ok(())
    }

    fn validate_acl_state(state: &AclState, installation_id: &str) -> Result<()> {
        let mut snapshot_paths = BTreeSet::new();
        let mut lease_ids = BTreeSet::new();
        if state.schema_version != ACL_STATE_SCHEMA
            || state.installation_id != installation_id
            || state.snapshots.iter().any(|snapshot| {
                snapshot.dacl_sddl.is_empty()
                    || !Path::new(&snapshot.path).is_absolute()
                    || !snapshot_paths.insert(snapshot.path.to_lowercase())
            })
        {
            bail!("ACL state does not belong to this installation");
        }
        for lease in &state.leases {
            validate_acl_record_data(lease, installation_id)?;
            if !lease_ids.insert(lease.lease_id.clone())
                || lease
                    .grants
                    .iter()
                    .any(|grant| !snapshot_paths.contains(&grant.path.to_lowercase()))
            {
                bail!("ACL state does not belong to this installation");
            }
        }
        Ok(())
    }

    fn remove_acl_receipt(path: &Path) -> Result<()> {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error).context("remove ACL lease"),
        }
    }

    fn apply_acl_grant(path: &str, capability_sid: &str, grant: AclGrant) -> Result<()> {
        update_command_acl_native(path, capability_sid, Some(grant), false)
            .with_context(|| AclPathFailure(path.to_owned()))
    }

    fn apply_acl_lease_grants(record: &AclLeaseRecord) -> Result<()> {
        if record.grants.iter().any(|grant| grant.protected_boundary) {
            let mut protected = true;
            for grant in record.grants.iter().filter(|grant| grant.protected_boundary) {
                update_command_acl_native(&grant.path, &record.capability_sid, None, protected)
                    .with_context(|| AclPathFailure(grant.path.clone()))?;
                protected = false;
            }
        }
        for grant in &record.grants {
            apply_acl_grant(&grant.path, &record.capability_sid, grant.access)?;
        }
        Ok(())
    }

    fn refresh_owned_runtime_acl_snapshots(installation_id: &str, root: &Path) -> Result<()> {
        if let Some(mut state) = read_acl_state(installation_id, root)? {
            refresh_runtime_acl_snapshots(&mut state, root)?;
        }
        Ok(())
    }

    fn refresh_runtime_acl_snapshots(state: &mut AclState, root: &Path) -> Result<()> {
        let Some(record) = ownership_record(&state.installation_id, root)? else {
            return Ok(());
        };
        let mut directories = runtime_directories(&record);
        if let Some(previous) = read_record(&receipt_path(root))? {
            validate_record(&previous, &state.installation_id)?;
            if previous.ownership_token != record.ownership_token
                || previous.profile_sid != record.profile_sid
            {
                bail!("Runtime ACL ownership records disagree; preserving snapshots");
            }
            directories.extend(runtime_directories(&previous));
        }
        let mut changed = false;
        for snapshot in &mut state.snapshots {
            if !Path::new(&snapshot.path).exists() {
                continue;
            }
            // Runtime receipts use canonical paths, while command snapshots retain the caller's
            // spelling (including short names, junctions, and extended-length prefixes).
            let canonical =
                fs::canonicalize(&snapshot.path).context("resolve runtime ACL snapshot")?;
            let canonical = canonical.to_string_lossy();
            let canonical = canonical.strip_prefix(r"\\?\").unwrap_or(&canonical);
            if !directories
                .iter()
                .any(|path| paths_equal(path, Path::new(canonical)))
            {
                continue;
            }
            // A command baseline predates a later runtime grant or revocation. Preserve only
            // the exact owned permanent ACE currently installed, never another command's ACEs.
            let granted = super::directory_access::is_granted(&snapshot.path, &record.profile_sid)?;
            let updated = runtime_snapshot_dacl(snapshot, &record.profile_sid, granted)?;
            if updated != snapshot.dacl_sddl {
                snapshot.dacl_sddl = updated;
                changed = true;
            }
        }
        if changed {
            write_acl_state(root, state)?;
        }
        Ok(())
    }

    fn runtime_snapshot_dacl(
        snapshot: &AclSnapshot,
        identity: &str,
        granted: bool,
    ) -> Result<String> {
        // Runtime profile permissions predate command parent traversal and intentionally retain
        // the legacy directory-listing mask for receipt and snapshot compatibility.
        const RUNTIME_DIRECTORY_ACCESS: u32 = 0x0012_0089;
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        let encoded = wide(&snapshot.dacl_sddl);
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(encoded.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }?;
        let _descriptor = LocalAllocation(descriptor.0);
        let mut present = BOOL::default();
        let mut defaulted = BOOL::default();
        let mut source = std::ptr::null_mut();
        unsafe {
            GetSecurityDescriptorDacl(descriptor, &mut present, &mut source, &mut defaulted)
        }?;
        if !present.as_bool() || source.is_null() {
            bail!("Runtime ACL snapshot has no concrete DACL");
        }
        let mut sid = PSID::default();
        let identity = wide(identity);
        unsafe { ConvertStringSidToSidW(PCWSTR(identity.as_ptr()), &mut sid) }?;
        let _sid = LocalAllocation(sid.0);
        let mut info = ACL_SIZE_INFORMATION::default();
        unsafe {
            GetAclInformation(
                source,
                (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }?;
        let bytes = info.AclBytesInUse as usize
            + size_of::<ACCESS_ALLOWED_ACE>()
            + unsafe { GetLengthSid(sid) } as usize;
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let target = storage.as_mut_ptr().cast::<ACL>();
        unsafe {
            InitializeAcl(
                target,
                (storage.len() * size_of::<usize>()) as u32,
                ACL_REVISION_DS,
            )
        }?;
        let mut found = false;
        let mut inserted = !granted;
        for index in 0..info.AceCount {
            let mut ace = std::ptr::null_mut();
            unsafe { GetAce(source, index, &mut ace) }?;
            let header = unsafe { &*ace.cast::<ACE_HEADER>() };
            if header.AceType <= 1 && header.AceSize as usize >= size_of::<ACCESS_ALLOWED_ACE>() {
                let entry = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
                if unsafe { EqualSid(sid, PSID((&entry.SidStart as *const u32).cast_mut().cast())) }
                    .is_ok()
                {
                    if found
                        || header.AceType != 0
                        || header.AceFlags != 0
                        || entry.Mask != RUNTIME_DIRECTORY_ACCESS
                    {
                        bail!(
                            "Unowned runtime permissions in ACL snapshot; preserving {}",
                            snapshot.path
                        );
                    }
                    found = true;
                    continue;
                }
            }
            if !inserted && header.AceFlags & INHERITED_ACE.0 as u8 != 0 {
                unsafe {
                    AddAccessAllowedAceEx(
                        target,
                        ACL_REVISION_DS,
                        Default::default(),
                        RUNTIME_DIRECTORY_ACCESS,
                        sid,
                    )
                }?;
                inserted = true;
            }
            unsafe {
                AddAce(
                    target,
                    ACL_REVISION_DS,
                    u32::MAX,
                    ace,
                    header.AceSize as u32,
                )
            }?;
        }
        if !inserted {
            unsafe {
                AddAccessAllowedAceEx(
                    target,
                    ACL_REVISION_DS,
                    Default::default(),
                    RUNTIME_DIRECTORY_ACCESS,
                    sid,
                )
            }?;
        }
        serialize_dacl(target)
    }

    fn acl_snapshot_with_grants(
        baseline: &AclSnapshot,
        grants: &[(&AclLeaseRecord, &AclLeaseGrant)],
        restricted_writes: &BTreeSet<(String, String)>,
    ) -> Result<AclSnapshot> {
        if grants.is_empty() {
            return Ok(baseline.clone());
        }
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(wide(&baseline.dacl_sddl).as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .context("parse leased filesystem ACL")?;
        let _descriptor = LocalAllocation(descriptor.0);
        let mut present = BOOL::default();
        let mut defaulted = BOOL::default();
        let mut dacl = std::ptr::null_mut();
        unsafe { GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted) }?;
        let mut entries = acl_entries(dacl)?;
        let mut desired = baseline.clone();
        desired.dacl_protected |= grants.iter().any(|(_, grant)| {
            grant.protected_boundary || grant.access == AclGrant::ReadOnlyDirectory
        });
        if desired.dacl_protected && !baseline.dacl_protected {
            entries.extend(inherited_acl_entries(&baseline.path)?);
        }
        let mut sids = Vec::new();
        for (lease, _) in grants {
            let mut sid = PSID::default();
            unsafe {
                ConvertStringSidToSidW(PCWSTR(wide(&lease.capability_sid).as_ptr()), &mut sid)
            }?;
            sids.push(LocalAllocation(sid.0));
        }
        let size = size_of::<ACL>()
            + entries.iter().map(Vec::len).sum::<usize>()
            + sids
                .iter()
                .map(|sid| {
                    size_of::<ACCESS_ALLOWED_ACE>() + unsafe { GetLengthSid(PSID(sid.0)) } as usize
                })
                .sum::<usize>();
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        let target = storage.as_mut_ptr().cast::<ACL>();
        unsafe {
            InitializeAcl(
                target,
                (storage.len() * size_of::<usize>()) as u32,
                ACL_REVISION_DS,
            )
        }?;
        // Compose the complete ACL in memory. Publishing the baseline first transiently revokes
        // other live kernels' access while recursive Windows inheritance propagation runs.
        for entry in entries
            .iter()
            .filter(|entry| entry[1] & INHERITED_ACE.0 as u8 == 0)
        {
            unsafe {
                AddAce(
                    target,
                    ACL_REVISION_DS,
                    u32::MAX,
                    entry.as_ptr().cast(),
                    entry.len() as u32,
                )
            }?;
        }
        for ((lease, grant), sid) in grants.iter().zip(&sids) {
            let access = if grant.access == AclGrant::ModifyTree
                && restricted_writes.contains(&(lease.lease_id.clone(), grant.path.clone()))
            {
                AclGrant::ReadOnlyTree
            } else {
                grant.access
            };
            let (mask, flags) = match access {
                AclGrant::ReadOnlyDirectory => (DIRECTORY_TRAVERSAL_ACCESS, 0),
                AclGrant::ReadOnlyTree => (
                    FILE_GENERIC_READ.0 | FILE_GENERIC_EXECUTE.0,
                    if Path::new(&baseline.path).is_dir() {
                        OBJECT_INHERIT_ACE.0 | CONTAINER_INHERIT_ACE.0
                    } else {
                        0
                    },
                ),
                AclGrant::ModifyTree => (
                    0x0013_01bf,
                    if Path::new(&baseline.path).is_dir() {
                        OBJECT_INHERIT_ACE.0 | CONTAINER_INHERIT_ACE.0
                    } else {
                        0
                    },
                ),
            };
            unsafe {
                AddAccessAllowedAceEx(target, ACL_REVISION_DS, ACE_FLAGS(flags), mask, PSID(sid.0))
            }?;
        }
        for entry in entries
            .iter()
            .filter(|entry| entry[1] & INHERITED_ACE.0 as u8 != 0)
        {
            unsafe {
                AddAce(
                    target,
                    ACL_REVISION_DS,
                    u32::MAX,
                    entry.as_ptr().cast(),
                    entry.len() as u32,
                )
            }?;
        }
        desired.dacl_sddl = serialize_dacl(target)?;
        Ok(desired)
    }

    pub fn restrict_folder_writes(
        installation_id: &str,
        requested_root: &str,
        lease_id: &str,
        folder: &str,
    ) -> Result<()> {
        let root = ownership_directory(installation_id, requested_root)?;
        require_absolute_acl_path(folder, "folder")?;
        let _lock = OperationLock::acquire(installation_id)?;
        let mut state = read_acl_state(installation_id, &root)?.context("no active ACL state")?;
        let lease = state
            .leases
            .iter()
            .find(|lease| lease.lease_id == lease_id)
            .context("unknown command filesystem lease")?;
        let receipts = read_acl_lease_receipts(installation_id, &root)?;
        if !process_is_running(lease.owner_process_id)
            || receipts.get(lease_id).is_none_or(|(_, receipt)| receipt != lease)
        {
            bail!("unverified command filesystem lease");
        }
        let target = Path::new(folder);
        let grant = lease
            .grants
            .iter()
            .find(|grant| {
                grant.access == AclGrant::ModifyTree && paths_equal(&grant.path, target)
            })
            .context("folder has no direct write grant")?;
        if lease.grants.iter().any(|other| {
            other.access == AclGrant::ModifyTree && !paths_equal(&other.path, target)
                && path_is_within(folder, Path::new(&other.path))
                && !state.restricted_writes.contains(&(lease_id.to_owned(), other.path.clone()))
        }) {
            bail!("another granted folder permits writes");
        }
        validate_acl_plan_path(&grant.path, "ro", "target", true, Some(&state), &BTreeSet::new())?;
        let snapshot = state
            .snapshots
            .iter()
            .find(|entry| paths_equal(&entry.path, target))
            .context("missing original folder permissions")?;
        let grants = state
            .leases
            .iter()
            .flat_map(|owner| {
                owner.grants.iter().filter(|entry| paths_equal(&entry.path, target))
                    .map(move |entry| (owner, entry))
            })
            .collect::<Vec<_>>();
        // Keep the immutable launch receipt verifiable. Persist the narrower policy before
        // applying it so a concurrent lease rebuild or a retry cannot restore the old grant.
        if state.restricted_writes.insert((lease_id.to_owned(), grant.path.clone())) {
            write_acl_state(&root, &state)?;
        }
        let desired = acl_snapshot_with_grants(snapshot, &grants, &state.restricted_writes)?;
        restore_acl_snapshot(&desired)?;
        if capture_acl_snapshot(&desired.path)? != desired {
            bail!("folder restriction could not be verified");
        }
        Ok(())
    }

    fn rebuild_acl_state(state: &mut AclState, ownership_root: &Path) -> Result<()> {
        refresh_runtime_acl_snapshots(state, ownership_root)?;
        let mut snapshots = state.snapshots.iter().collect::<Vec<_>>();
        snapshots.sort_by_key(|snapshot| Path::new(&snapshot.path).components().count());
        let mut leases = state.leases.iter().collect::<Vec<_>>();
        leases.sort_by(|left, right| left.lease_id.cmp(&right.lease_id));

        for snapshot in snapshots {
            let grants = leases
                .iter()
                .flat_map(|lease| {
                    lease
                        .grants
                        .iter()
                        .filter(|grant| paths_equal(&grant.path, Path::new(&snapshot.path)))
                        .map(move |grant| (*lease, grant))
                })
                .collect::<Vec<_>>();
            restore_acl_snapshot(&acl_snapshot_with_grants(snapshot, &grants, &state.restricted_writes)?)
                .with_context(|| AclPathFailure(snapshot.path.clone()))?;
        }
        Ok(())
    }

    fn prune_acl_snapshots(state: &mut AclState) {
        state.restricted_writes.retain(|(lease_id, _)| {
            state.leases.iter().any(|lease| lease.lease_id == *lease_id)
        });
        let active_paths = state
            .leases
            .iter()
            .flat_map(|lease| lease.grants.iter())
            .map(|grant| grant.path.to_lowercase())
            .collect::<BTreeSet<_>>();
        state
            .snapshots
            .retain(|snapshot| active_paths.contains(&snapshot.path.to_lowercase()));
    }

    fn release_acl_lease_locked(
        installation_id: &str,
        ownership_root: &Path,
        lease_id: &str,
    ) -> Result<()> {
        let Some(mut state) = read_acl_state(installation_id, ownership_root)? else {
            let receipt = acl_directory(ownership_root).join(format!("{lease_id}.json"));
            if receipt.exists() {
                bail!("ACL state is missing; preserving the lease receipt and filesystem ACLs");
            }
            return Ok(());
        };
        let changes_permissions = state
            .leases
            .iter()
            .find(|lease| lease.lease_id == lease_id)
            .map_or(true, |lease| !lease.grants.is_empty());
        state.leases.retain(|lease| lease.lease_id != lease_id);
        write_acl_state(ownership_root, &state)?;
        if changes_permissions {
            rebuild_acl_state(&mut state, ownership_root)?;
        }
        remove_acl_receipt(&acl_directory(ownership_root).join(format!("{lease_id}.json")))?;
        if changes_permissions {
            prune_acl_snapshots(&mut state);
        }
        write_acl_state(ownership_root, &state)
    }

    fn recover_acl_leases(
        installation_id: &str,
        ownership_root: &Path,
        include_running: bool,
    ) -> Result<()> {
        let receipts = read_acl_lease_receipts(installation_id, ownership_root)?;

        let Some(mut state) = read_acl_state(installation_id, ownership_root)? else {
            if receipts.is_empty() {
                return Ok(());
            }
            bail!("ACL state is missing; preserving lease receipts and filesystem ACLs");
        };
        let original_lease_count = state.leases.len();
        let mut retained = Vec::new();
        for lease in state.leases.drain(..) {
            let Some((_, receipt)) = receipts.get(&lease.lease_id) else {
                continue;
            };
            if receipt != &lease {
                bail!("ACL state and lease receipt disagree; preserving filesystem ACLs");
            }
            if !include_running && process_is_running(lease.owner_process_id) {
                retained.push(lease);
            }
        }
        // A complete set of live, matching receipts has nothing to recover. Rebuilding it
        // would revoke and propagate the same active grants through entire runtime trees.
        if !retained.is_empty()
            && retained.len() == original_lease_count
            && retained.len() == receipts.len()
        {
            return Ok(());
        }
        state.leases = retained;
        write_acl_state(ownership_root, &state)?;
        rebuild_acl_state(&mut state, ownership_root)?;
        for (lease_id, (path, _)) in receipts {
            if !state.leases.iter().any(|lease| lease.lease_id == lease_id) {
                remove_acl_receipt(&path)?;
            }
        }
        prune_acl_snapshots(&mut state);
        write_acl_state(ownership_root, &state)?;
        Ok(())
    }

    fn required_command_acl_grants(spec: &LaunchSpec) -> Result<BTreeMap<String, AclGrant>> {
        validate_denied_roots(spec)?;
        let mut grants = BTreeMap::new();
        for path in &spec.read_only_roots {
            if !appcontainer_reads_without_capability(path) {
                grants.insert(path.clone(), AclGrant::ReadOnlyTree);
            }
        }
        for (path, access) in plan_writable_acl_grants(spec)? {
            super::merge_acl_grant(&mut grants, path, access);
        }
        Ok(grants)
    }

    #[derive(Debug)]
    struct AclPathFailure(String);

    impl std::fmt::Display for AclPathFailure {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "grant AppContainer access to {}", self.0)
        }
    }

    #[derive(Debug)]
    struct AclRollbackIncomplete(String);

    impl std::fmt::Display for AclRollbackIncomplete {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(
                f,
                "rollback command filesystem ACLs also failed: {}",
                self.0
            )
        }
    }

    fn omit_failed_optional_roots(spec: &mut LaunchSpec, error: &anyhow::Error) -> bool {
        // An incomplete rollback must keep its recovery receipts and abort before child launch.
        if error.downcast_ref::<AclRollbackIncomplete>().is_some() {
            return false;
        }
        let Some(AclPathFailure(path)) = error.downcast_ref::<AclPathFailure>() else {
            return false;
        };
        let failed_root = spec
            .optional_read_only_roots
            .iter()
            .chain(&spec.optional_read_write_roots)
            .any(|root| paths_equal(root, Path::new(path)));
        let failed_write_boundary = spec
            .denied_write_roots
            .iter()
            .any(|root| paths_equal(root, Path::new(path)));
        let mut removed = false;
        for (roots, writable) in [
            (&mut spec.optional_read_only_roots, false),
            (&mut spec.optional_read_write_roots, true),
        ] {
            roots.retain(|root| {
                // Retry independent overlapping roots before deciding they also fail. A tree
                // grant can fail while a parent read grant or child traversal still succeeds.
                let affected = if failed_root {
                    paths_equal(root, Path::new(path))
                } else {
                    path_is_within(root, Path::new(path))
                        || (writable
                            && failed_write_boundary
                            && path_is_within(path, Path::new(root)))
                };
                removed |= affected;
                !affected
            });
        }
        removed
    }

    fn admit_optional_roots(spec: &LaunchSpec) -> LaunchSpec {
        let mut admitted = spec.clone();
        for roots in [
            &mut admitted.optional_read_only_roots,
            &mut admitted.optional_read_write_roots,
        ] {
            roots.retain(|path| {
                !spec.denied_read_roots.iter().any(|denied| {
                    path_is_within(path, Path::new(denied))
                        || path_is_within(denied, Path::new(path))
                }) && can_grant_optional_read_root(path)
            });
        }
        admitted.optional_read_write_roots.retain(|path| {
            let mut optional = spec.clone();
            optional.read_only_roots.clear();
            optional.read_write_roots = vec![path.clone()];
            // A denied-write ancestor cannot re-grant write access, and a root whose protected
            // descendants cannot be projected is unavailable too. Reject both during admission so
            // they never reach the required workload retry path.
            validate_denied_roots(&optional).is_ok()
                && plan_writable_acl_grants(&optional).is_ok()
        });
        admitted
    }

    impl AclLease {
        fn acquire(
            installation_id: &str,
            ownership_root: &Path,
            lease_id: String,
            capability: &CommandCapability,
            spec: &LaunchSpec,
        ) -> Result<Self> {
            let mut admitted = admit_optional_roots(spec);
            loop {
                let mut required = spec.clone();
                required
                    .read_only_roots
                    .extend(admitted.optional_read_only_roots.iter().cloned());
                required
                    .read_write_roots
                    .extend(admitted.optional_read_write_roots.iter().cloned());
                match Self::acquire_required(
                    installation_id,
                    ownership_root,
                    lease_id.clone(),
                    capability,
                    &required,
                ) {
                    Ok(lease) => return Ok(lease),
                    Err(error) if omit_failed_optional_roots(&mut admitted, &error) => continue,
                    Err(error) => return Err(error),
                }
            }
        }

        fn acquire_required(
            installation_id: &str,
            ownership_root: &Path,
            lease_id: String,
            capability: &CommandCapability,
            spec: &LaunchSpec,
        ) -> Result<Self> {
            let mut grants = required_command_acl_grants(spec)?;
            grants.retain(|path, access| {
                if *access != AclGrant::ReadOnlyDirectory {
                    return true;
                }
                // Do not even probe or mutate system-managed ancestors such as C:\Users. Parent
                // traversal is allowed only inside the managed path below that boundary.
                if parent_acl_grant_is_system_boundary(path) {
                    return false;
                }
                parent_acl_grant_is_allowed(
                    path,
                    &spec.denied_read_roots,
                    appcontainer_reads_without_capability(path),
                    can_grant_optional_read_root(path),
                )
            });
            let mut grants = grants.into_iter().collect::<Vec<_>>();
            grants.sort_by_key(|(path, _)| Path::new(path).components().count());
            let path = acl_directory(ownership_root).join(format!("{lease_id}.json"));
            let record = AclLeaseRecord {
                schema_version: ACL_LEASE_SCHEMA,
                installation_id: installation_id.to_owned(),
                lease_id,
                owner_process_id: unsafe { GetCurrentProcessId() },
                capability_name: capability.name().to_owned(),
                capability_sid: sid_text(capability.sid())?,
                grants: grants
                    .into_iter()
                    .map(|(path, access)| AclLeaseGrant {
                        protected_boundary: is_protected_write_boundary(spec, &path),
                        path,
                        access,
                    })
                    .collect(),
            };
            let mut state = read_acl_state(installation_id, ownership_root)?.unwrap_or(AclState {
                schema_version: ACL_STATE_SCHEMA,
                installation_id: installation_id.to_owned(),
                snapshots: Vec::new(),
                leases: Vec::new(),
                restricted_writes: BTreeSet::new(),
            });
            if state.leases.iter().any(|lease| lease.lease_id == record.lease_id) || path.try_exists()? {
                bail!("duplicate command filesystem lease");
            }
            for grant in &record.grants {
                if !state
                    .snapshots
                    .iter()
                    .any(|snapshot| paths_equal(&snapshot.path, Path::new(&grant.path)))
                {
                    state.snapshots.push(
                        capture_acl_snapshot(&grant.path)
                            .with_context(|| AclPathFailure(grant.path.clone()))?,
                    );
                }
            }
            let had_existing_leases = !state.leases.is_empty();
            state.leases.push(record.clone());
            state
                .leases
                .sort_by(|left, right| left.lease_id.cmp(&right.lease_id));
            write_acl_state(ownership_root, &state)?;
            // Network-fence probes have no filesystem grants. Adding their process receipt
            // must not revoke and re-propagate another live kernel's directory permissions.
            let changes_permissions = !record.grants.is_empty();
            if let Err(error) = write_acl_record(&path, &record).and_then(|()| {
                if changes_permissions {
                    if had_existing_leases {
                        rebuild_acl_state(&mut state, ownership_root)?;
                    } else {
                        apply_acl_lease_grants(&record)?;
                    }
                }
                #[cfg(test)]
                if let Some(hook) = tests::AFTER_ACL_GRANT.with(|hook| hook.borrow_mut().take()) {
                    hook(&record)?;
                }
                Ok(())
            }) {
                state
                    .leases
                    .retain(|lease| lease.lease_id != record.lease_id);
                let rollback = write_acl_state(ownership_root, &state)
                    .and_then(|()| {
                        if changes_permissions {
                            rebuild_acl_state(&mut state, ownership_root)
                        } else {
                            Ok(())
                        }
                    })
                    .and_then(|()| remove_acl_receipt(&path))
                    .and_then(|()| {
                        if changes_permissions {
                            prune_acl_snapshots(&mut state);
                        }
                        write_acl_state(ownership_root, &state)
                    });
                return match rollback {
                    Ok(()) => Err(error),
                    Err(rollback_error) => {
                        Err(error.context(AclRollbackIncomplete(format!("{rollback_error:#}"))))
                    }
                };
            }
            Ok(Self {
                installation_id: installation_id.to_owned(),
                ownership_root: ownership_root.to_owned(),
                record,
                released: false,
            })
        }

        fn release(&mut self) -> Result<()> {
            if self.released {
                return Ok(());
            }
            let _lock = OperationLock::acquire(&self.installation_id)?;
            release_acl_lease_locked(
                &self.installation_id,
                &self.ownership_root,
                &self.record.lease_id,
            )?;
            self.released = true;
            Ok(())
        }
    }

    impl Drop for AclLease {
        fn drop(&mut self) {
            let _ = self.release();
        }
    }

    struct AttributeList {
        storage: Vec<usize>,
    }

    impl AttributeList {
        fn new(capabilities: &SECURITY_CAPABILITIES) -> Result<Self> {
            let mut bytes = 0usize;
            let _ = unsafe { InitializeProcThreadAttributeList(None, 1, Some(0), &mut bytes) };
            if bytes == 0 {
                bail!("Windows did not report a process attribute list size");
            }
            let mut result = Self {
                storage: vec![0usize; bytes.div_ceil(size_of::<usize>())],
            };
            let pointer = result.pointer();
            unsafe { InitializeProcThreadAttributeList(Some(pointer), 1, Some(0), &mut bytes) }
                .context("initialize process attributes")?;
            unsafe {
                UpdateProcThreadAttribute(
                    pointer,
                    0,
                    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                    Some((capabilities as *const SECURITY_CAPABILITIES).cast()),
                    size_of::<SECURITY_CAPABILITIES>(),
                    None,
                    None,
                )
            }
            .context("set AppContainer process attribute")?;
            Ok(result)
        }

        fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            LPPROC_THREAD_ATTRIBUTE_LIST(self.storage.as_mut_ptr().cast())
        }
    }

    impl Drop for AttributeList {
        fn drop(&mut self) {
            unsafe { DeleteProcThreadAttributeList(self.pointer()) };
        }
    }

    struct Handle(HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    struct TerminateOnDrop {
        process: HANDLE,
        armed: bool,
    }

    impl Drop for TerminateOnDrop {
        fn drop(&mut self) {
            if self.armed {
                unsafe {
                    let _ = TerminateProcess(self.process, 1);
                }
            }
        }
    }

    // This pipe is a per-process resource, never an ACL lease on a user-owned object. Only the
    // current user and this command's capability may read it; the exact child must connect.
    struct ShellControlPipe {
        pipe: fs::File,
        null_input: Handle,
    }

    impl ShellControlPipe {
        fn create(spec: &LaunchSpec, capability: Option<PSID>) -> Result<Option<Self>> {
            let Some(name) = &spec.shell_control_pipe else {
                return Ok(None);
            };
            let suffix = name
                .strip_prefix("OpenScience.Shell.")
                .context("invalid Shell control pipe prefix")?;
            if suffix.len() != 32 || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                bail!("invalid Shell control pipe identity");
            }
            let grant = capability
                .map(sid_text)
                .transpose()?
                .map(|sid| format!("(A;;GR;;;{sid})"))
                .unwrap_or_default();
            let sddl = wide(&format!(
                "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GR;;;{}){grant}",
                process_user_sid(unsafe { GetCurrentProcess() })?
            ));
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    PCWSTR(sddl.as_ptr()),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    None,
                )
            }
            .context("create Shell pipe security")?;
            let attributes = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor.0,
                bInheritHandle: false.into(),
            };
            let path = wide(&format!(r"\\.\pipe\{name}"));
            let handle = unsafe {
                CreateNamedPipeW(
                    PCWSTR(path.as_ptr()),
                    PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    65536,
                    0,
                    0,
                    Some(&attributes),
                )
            };
            unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
            if handle.is_invalid() {
                return Err(windows::core::Error::from_thread().into());
            }
            let pipe = unsafe { fs::File::from_raw_handle(handle.0) };
            let inherited = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                bInheritHandle: true.into(),
                ..Default::default()
            };
            let null_input = Handle(
                unsafe {
                    CreateFileW(
                        PCWSTR(wide("NUL").as_ptr()),
                        GENERIC_READ.0,
                        FILE_SHARE_READ | FILE_SHARE_WRITE,
                        Some(&inherited),
                        OPEN_EXISTING,
                        FILE_ATTRIBUTE_NORMAL,
                        None,
                    )
                }
                .context("open Shell null stdin")?,
            );
            // Do not leak the application's protocol-input handle into the workload/descendants.
            unsafe {
                SetHandleInformation(
                    HANDLE(std::io::stdin().as_raw_handle()),
                    HANDLE_FLAG_INHERIT.0,
                    Default::default(),
                )
            }
            .context("make Shell protocol input private")?;
            Ok(Some(Self { pipe, null_input }))
        }

        fn forward(
            &mut self,
            process: HANDLE,
            timeout: u32,
            termination_request_path: Option<&str>,
            termination_request_token: Option<&str>,
        ) -> Result<WAIT_EVENT> {
            let started = Instant::now();
            loop {
                let state = unsafe { WaitForSingleObject(process, 10) };
                if state != WAIT_TIMEOUT {
                    return Ok(state);
                }
                if termination_request_path.is_some_and(|path| {
                    termination_request_token.is_some_and(|token| {
                        fs::read_to_string(path)
                            .map(|contents| contents == token)
                            .unwrap_or(false)
                    })
                }) {
                    return Ok(WAIT_ABANDONED);
                }
                if started.elapsed() > Duration::from_secs(30) {
                    bail!("Shell control pipe connection timed out");
                }
                match unsafe { ConnectNamedPipe(pipe_handle(&self.pipe), None) } {
                    Ok(()) => break,
                    Err(error) if error.code() == ERROR_PIPE_CONNECTED.to_hresult() => break,
                    Err(error) if error.code() == ERROR_PIPE_LISTENING.to_hresult() => continue,
                    Err(error) => return Err(error.into()),
                }
            }
            let mut peer = 0;
            unsafe { GetNamedPipeClientProcessId(pipe_handle(&self.pipe), &mut peer) }
                .context("identify Shell control client")?;
            if peer != unsafe { GetProcessId(process) } {
                bail!("unexpected Shell control client")
            }
            let input = HANDLE(std::io::stdin().as_raw_handle());
            let mut buffer = [0u8; 8192];
            let mut pending = 0;
            let mut offset = 0;
            loop {
                let state = unsafe { WaitForSingleObject(process, 10) };
                if state != WAIT_TIMEOUT {
                    return Ok(state);
                }
                if termination_request_path.is_some_and(|path| {
                    termination_request_token.is_some_and(|token| {
                        fs::read_to_string(path)
                            .map(|contents| contents == token)
                            .unwrap_or(false)
                    })
                }) {
                    return Ok(WAIT_ABANDONED);
                }
                if timeout != INFINITE && started.elapsed() >= Duration::from_millis(timeout.into())
                {
                    return Ok(WAIT_TIMEOUT);
                }
                if offset == pending {
                    let mut available = 0;
                    unsafe { PeekNamedPipe(input, None, 0, None, Some(&mut available), None) }
                        .context("read Shell protocol input")?;
                    if available == 0 {
                        continue;
                    }
                    let count = (available as usize).min(buffer.len());
                    let mut read = 0;
                    unsafe { ReadFile(input, Some(&mut buffer[..count]), Some(&mut read), None) }
                        .context("read Shell control frame")?;
                    pending = read as usize;
                    offset = 0;
                    if pending == 0 {
                        bail!("Shell protocol input closed")
                    }
                }
                match self.pipe.write(&buffer[offset..pending]) {
                    Ok(count) => offset += count,
                    // A nonblocking byte pipe can be full while the interpreter runs a cell.
                    Err(error) if error.raw_os_error() == Some(232) => {}
                    Err(error) => return Err(error).context("write Shell control frame"),
                }
            }
        }
    }

    fn run_suspended_process_in_job(
        spec: &LaunchSpec,
        process: &Handle,
        thread: &Handle,
        terminate: &mut TerminateOnDrop,
        operation_lock: Option<OperationLock>,
        timeout: u32,
        mut control: Option<ShellControlPipe>,
    ) -> Result<u32> {
        let job = Handle(
            unsafe { CreateJobObjectW(None, PCWSTR::null()) }.context("create process job")?,
        );
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        }
        .context("configure process job")?;
        unsafe { AssignProcessToJobObject(job.0, process.0) }.context("assign process job")?;
        if unsafe { ResumeThread(thread.0) } == u32::MAX {
            bail!("resume supervised process");
        }
        terminate.armed = false;
        drop(operation_lock);
        let wait = match &mut control {
            Some(pipe) => pipe.forward(
                process.0,
                timeout,
                spec.termination_request_path.as_deref(),
                spec.termination_proof_token.as_deref(),
            ),
            None => {
                let started = Instant::now();
                loop {
                    let state = unsafe { WaitForSingleObject(process.0, 10) };
                    if state != WAIT_TIMEOUT
                        || super::termination_request_matches(spec)
                        || (timeout != INFINITE
                            && started.elapsed() >= Duration::from_millis(timeout.into()))
                    {
                        break Ok(
                            if state == WAIT_TIMEOUT && super::termination_request_matches(spec) {
                                WAIT_ABANDONED
                            } else {
                                state
                            },
                        );
                    }
                }
            }
        };
        if wait.is_err() {
            unsafe { TerminateJobObject(job.0, 1) }
                .context("stop failed Shell control transport")?;
            unsafe { WaitForSingleObject(process.0, INFINITE) };
        }
        let process_wait = *wait.as_ref().unwrap_or(&WAIT_OBJECT_0);
        if process_wait == WAIT_TIMEOUT || process_wait == WAIT_ABANDONED {
            unsafe { TerminateJobObject(job.0, 1) }.context("stop timed-out R verification")?;
            unsafe { WaitForSingleObject(process.0, INFINITE) };
        }
        if process_wait != WAIT_OBJECT_0
            && process_wait != WAIT_TIMEOUT
            && process_wait != WAIT_ABANDONED
        {
            bail!("wait for supervised process returned {process_wait:?}");
        }
        let mut exit_code = 1u32;
        unsafe { GetExitCodeProcess(process.0, &mut exit_code) }
            .context("read process exit code")?;
        // A successful supervisor exit is an explicit termination proof for cleanup callers. Do
        // not rely only on KILL_ON_JOB_CLOSE: terminate the remaining helpers and wait until the
        // Job reports zero active processes before returning.
        unsafe { TerminateJobObject(job.0, 1) }.context("terminate process job")?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            unsafe {
                QueryInformationJobObject(
                    Some(job.0),
                    JobObjectBasicAccountingInformation,
                    (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )
            }
            .context("query process job accounting")?;
            if accounting.ActiveProcesses == 0 {
                break;
            }
            if Instant::now() >= deadline {
                bail!("timed out waiting for process job termination");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        drop(control);
        super::write_process_proof_state(spec, "started-and-reaped")?;
        drop(job);
        wait?;
        if process_wait == WAIT_TIMEOUT {
            bail!("R verification timed out");
        }
        Ok(exit_code)
    }

    fn launch_child(
        spec: &LaunchSpec,
        app_container_sid: PSID,
        capability: &mut CommandCapability,
        operation_lock: OperationLock,
        timeout: u32,
        stdout: Option<HANDLE>,
    ) -> Result<u32> {
        let mut pending = super::PendingLaunchProof::new(spec)?;
        let control = ShellControlPipe::create(spec, Some(capability.sid()))?;
        let capabilities = SECURITY_CAPABILITIES {
            AppContainerSid: app_container_sid,
            Capabilities: capability.entries.as_mut_ptr(),
            CapabilityCount: capability.entries.len() as u32,
            Reserved: 0,
        };
        let mut attributes = AttributeList::new(&capabilities)?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = control
            .as_ref()
            .map_or(HANDLE(std::io::stdin().as_raw_handle()), |pipe| {
                pipe.null_input.0
            });
        startup.StartupInfo.hStdOutput =
            stdout.unwrap_or(HANDLE(std::io::stdout().as_raw_handle()));
        startup.StartupInfo.hStdError = HANDLE(std::io::stderr().as_raw_handle());
        startup.lpAttributeList = attributes.pointer();

        let mut mutable_command = wide(&command_line(spec));
        let current_directory = wide(&spec.cwd);
        let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
        // Once creation begins, a crash must retain the conservative unknown state.
        pending.hand_off();
        let created = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                Some(PWSTR(mutable_command.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
                None,
                PCWSTR(current_directory.as_ptr()),
                (&startup as *const STARTUPINFOEXW).cast(),
                &mut process_info,
            )
        }
        .context("create AppContainer process");
        if let Err(error) = created {
            let _ = super::write_process_proof_state(spec, "never-started");
            return Err(error);
        }
        let process = Handle(process_info.hProcess);
        let thread = Handle(process_info.hThread);
        let mut terminate = TerminateOnDrop {
            process: process.0,
            armed: true,
        };
        let capability_enabled = process_has_enabled_capability(process.0, capability.sid());
        match capability_enabled {
            Ok(true) => {}
            Ok(false) => {
                unsafe { TerminateProcess(process.0, 1) }
                    .context("terminate process missing command filesystem capability")?;
                bail!("created process token did not enable command filesystem capability");
            }
            Err(error) => {
                let _ = unsafe { TerminateProcess(process.0, 1) };
                return Err(error.context("verify command filesystem capability"));
            }
        }

        run_suspended_process_in_job(
            spec,
            &process,
            &thread,
            &mut terminate,
            Some(operation_lock),
            timeout,
            control,
        )
    }

    pub fn supervise(spec: LaunchSpec) -> Result<u32> {
        let mut pending = super::PendingLaunchProof::new(&spec)?;
        let control = ShellControlPipe::create(&spec, None)?;
        let mut startup = STARTUPINFOW {
            cb: size_of::<STARTUPINFOW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdInput: control
                .as_ref()
                .map_or(HANDLE(std::io::stdin().as_raw_handle()), |pipe| {
                    pipe.null_input.0
                }),
            hStdOutput: HANDLE(std::io::stdout().as_raw_handle()),
            hStdError: HANDLE(std::io::stderr().as_raw_handle()),
            ..Default::default()
        };
        let mut mutable_command = wide(&command_line(&spec));
        let current_directory = wide(&spec.cwd);
        let mut process_info: PROCESS_INFORMATION = unsafe { zeroed() };
        pending.hand_off();
        let created = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                Some(PWSTR(mutable_command.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_SUSPENDED,
                None,
                PCWSTR(current_directory.as_ptr()),
                &mut startup,
                &mut process_info,
            )
        }
        .context("create supervised process");
        if let Err(error) = created {
            let _ = super::write_process_proof_state(&spec, "never-started");
            return Err(error);
        }
        let process = Handle(process_info.hProcess);
        let thread = Handle(process_info.hThread);
        let mut terminate = TerminateOnDrop {
            process: process.0,
            armed: true,
        };
        run_suspended_process_in_job(
            &spec,
            &process,
            &thread,
            &mut terminate,
            None,
            INFINITE,
            control,
        )
    }

    pub fn launch(installation_id: &str, requested_root: &str, spec: LaunchSpec) -> Result<u32> {
        let mut pending = super::PendingLaunchProof::new(&spec)?;
        let operation_lock = OperationLock::acquire(installation_id)?;
        let ownership_root = ownership_directory(installation_id, requested_root)?;
        recover_acl_leases(installation_id, &ownership_root, false)?;
        let Some(record) = ownership_record(installation_id, &ownership_root)? else {
            bail!("Notebook AppContainer is not owned by this installation");
        };
        let sid = profile_sid(&record.profile_name)?;
        if record.state != OwnershipState::Owned {
            bail!("Notebook AppContainer setup is incomplete");
        }
        if !profile_exists(sid.0)? || !loopback_contains(sid.0)? {
            bail!("Notebook AppContainer setup is incomplete");
        }
        let lease_id = match spec.termination_proof_token.as_deref() {
            Some(token) if valid_lease_id(token) => token.to_owned(),
            _ => new_lease_id()?,
        };
        let capability_name = command_capability_name(installation_id, &lease_id);
        let mut capability = CommandCapability::new(capability_name)?;
        let mut lease = AclLease::acquire(
            installation_id,
            &ownership_root,
            lease_id,
            &capability,
            &spec,
        )?;
        pending.hand_off();
        let result = launch_child(
            &spec,
            sid.0,
            &mut capability,
            operation_lock,
            INFINITE,
            None,
        );
        let release = lease.release();
        match (result, release) {
            (Ok(code), Ok(())) => Ok(code),
            (Err(error), Ok(())) => Err(error),
            (Ok(_), Err(error)) => Err(error.context("release command filesystem ACLs")),
            (Err(error), Err(release_error)) => Err(error.context(format!(
                "release command filesystem ACLs also failed: {release_error:#}"
            ))),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        type AclGrantHook = Box<dyn FnOnce(&AclLeaseRecord) -> Result<()>>;
        thread_local! {
            // One-shot and thread-local so fault injection cannot affect other native tests.
            pub(super) static AFTER_ACL_GRANT: std::cell::RefCell<Option<AclGrantHook>> =
                std::cell::RefCell::new(None);
        }
        use crate::WINDOWS_ACL_TARGET_MISSING_MARKER;

        #[test]
        fn configured_rejects_unconfirmed_absence_during_a_mutation() {
            let installation_id = &new_resource_key().unwrap()[..24];
            let parent = unique_test_root("configured-transition");
            let root = parent.join(installation_id);
            let requested = root.to_string_lossy();
            assert!(!configured(installation_id, &requested).unwrap());
            {
                let _lock = OperationLock::acquire(installation_id).unwrap();
                // A different thread must not treat a writer's temporarily absent journal as off.
                let result = std::thread::scope(|scope| {
                    scope.spawn(|| configured(installation_id, &requested)).join().unwrap()
                });
                assert!(format!("{:#}", result.unwrap_err()).contains("configuration is changing"));
                prepare_setup(installation_id, &requested).unwrap();
                let result = std::thread::scope(|scope| {
                    scope.spawn(|| configured(installation_id, &requested)).join().unwrap()
                });
                assert!(result.unwrap());
            }
            cancel_setup(installation_id, &requested).unwrap();
            assert!(!configured(installation_id, &requested).unwrap());
            fs::remove_dir_all(parent).unwrap();
        }

        #[test]
        fn profile_process_stop_accepts_an_already_exited_process() {
            use std::os::windows::process::CommandExt;

            let mut child = Command::new(
                Path::new(&std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe"),
            )
            .args(["/d", "/c", "exit", "0"])
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
            child.wait().unwrap();
            // Retain the same process handle across exit, as profile enumeration does.
            stop_profile_process(HANDLE(child.as_raw_handle()), child.id()).unwrap();
        }

        #[test]
        fn profile_process_stop_preserves_errors_for_a_running_process() {
            let pid = std::process::id();
            let process = Handle(
                unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        false,
                        pid,
                    )
                }
                .unwrap(),
            );
            assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
            // This handle deliberately lacks terminate rights; the test process stays alive.
            let error = stop_profile_process(process.0, pid).unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains(&format!("stop AppContainer process {pid}"))
            );
            assert_eq!(unsafe { WaitForSingleObject(process.0, 0) }, WAIT_TIMEOUT);
        }

        #[test]
        fn profile_process_stop_waits_for_a_running_process_to_exit() {
            use std::os::windows::process::CommandExt;
            use std::process::Stdio;

            let mut child = Command::new(
                Path::new(&std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe"),
            )
            .args(["/d", "/c", "set /p value="])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
            let process = HANDLE(child.as_raw_handle());
            assert_eq!(unsafe { WaitForSingleObject(process, 0) }, WAIT_TIMEOUT);
            let result = stop_profile_process(process, child.id());
            let stopped = unsafe { WaitForSingleObject(process, 0) };
            // Reap the owned fixture even if the assertion fails.
            let _ = child.kill();
            child.wait().unwrap();
            result.unwrap();
            assert_eq!(stopped, WAIT_OBJECT_0);
        }

        #[test]
        fn profile_boundary_exemption_does_not_cover_arbitrary_volume_children() {
            assert!(crate::is_windows_profile_boundary(Path::new(r"C:\Users")));
            assert!(!crate::is_windows_profile_boundary(Path::new(r"D:\workspace")));
        }

        #[test]
        fn pending_launch_is_not_a_terminal_never_started_proof() {
            let installation_id = "abcdef0123456789abcdef01";
            let root = unique_test_root("pending-launch-proof");
            fs::create_dir_all(&root).unwrap();
            let proof = root.join("termination.json");
            let ownership = root.join(installation_id);
            let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                "executable": "unused", "arguments": [], "cwd": root,
                "readOnlyRoots": [], "readWriteRoots": [], "deniedReadRoots": [],
                "deniedWriteRoots": [], "terminationProofPath": proof,
                "terminationProofToken": "pending-launch"
            })).unwrap();
            let lock = OperationLock::acquire(installation_id).unwrap();
            let child = std::thread::spawn(move || {
                launch(installation_id, &ownership.to_string_lossy(), spec)
            });
            let deadline = Instant::now() + Duration::from_secs(5);
            let preparing = loop {
                if let Ok(bytes) = fs::read(&proof) {
                    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        break value;
                    }
                }
                assert!(Instant::now() < deadline, "launch did not publish preparation state");
                std::thread::sleep(Duration::from_millis(10));
            };
            drop(lock);
            assert!(child.join().unwrap().is_err());
            let finished: serde_json::Value = serde_json::from_slice(&fs::read(&proof).unwrap()).unwrap();
            fs::remove_dir_all(root).unwrap();
            assert_eq!(preparing["processState"], "termination-unknown");
            assert_eq!(finished["processState"], "never-started");
        }

        #[test]
        fn shell_control_pipe_rejects_unowned_names_before_creating_resources() {
            for name in [
                "other-pipe",
                "OpenScience.Shell.short",
                "OpenScience.Shell.0000000000000000000000000000000/",
            ] {
                let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                    "executable": "unused", "arguments": [], "cwd": ".",
                    "readOnlyRoots": [], "readWriteRoots": [], "deniedReadRoots": [],
                    "deniedWriteRoots": [], "shellControlPipe": name
                }))
                .unwrap();
                assert!(ShellControlPipe::create(&spec, None).is_err());
            }
        }

        fn unique_test_root(label: &str) -> PathBuf {
            std::env::temp_dir().join(format!(
                "open-science-{label}-{}-{:?}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
        }

        #[test]
        fn directory_listing_can_authorize_and_revoke_an_in_use_directory() {
            use std::os::windows::fs::OpenOptionsExt;

            for protected in [false, true] {
                let root = unique_test_root("directory-listing-in-use");
                let child = root.join("child");
                fs::create_dir_all(&child).unwrap();
                let path = root.to_string_lossy();
                let child_path = child.to_string_lossy();
                if protected {
                    run_icacls(
                        &path,
                        &["/inheritancelevel:d", "/Q"],
                        "protect test directory",
                    )
                    .unwrap();
                }
                let original = capture_acl_snapshot(&path).unwrap();
                // A legacy child's control flags make accidental inheritance propagation observable,
                // even when reapplying the parent's existing ACEs would otherwise look unchanged.
                let mut child_legacy = capture_acl_snapshot(&child_path).unwrap();
                child_legacy.dacl_auto_inherited = false;
                child_legacy.dacl_auto_inherit_requested = false;
                restore_acl_snapshot(&child_legacy).unwrap();
                let child_original = capture_acl_snapshot(&child_path).unwrap();
                let capability = CommandCapability::new(format!(
                    "open-science.test.{}",
                    new_resource_key().unwrap()
                ))
                .unwrap();
                let identity = sid_text(capability.sid()).unwrap();
                // Match an ancestor held as a process working directory: reading and writing are
                // shared, but deletion is not. ACL updates must not request deletion access.
                let held = fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0x1 | 0x2)
                    .custom_flags(0x0200_0000) // FILE_FLAG_BACKUP_SEMANTICS
                    .open(&root)
                    .unwrap();
                let result = (|| -> Result<()> {
                    super::super::directory_access::update(&path, &identity, true, false)?;
                    assert!(super::super::directory_access::is_granted(
                        &path, &identity
                    )?);
                    let granted = capture_acl_snapshot(&path)?;
                    assert_eq!(granted.dacl_protected, original.dacl_protected);
                    assert_eq!(granted.dacl_auto_inherited, original.dacl_auto_inherited);
                    assert_eq!(
                        granted.dacl_auto_inherit_requested,
                        original.dacl_auto_inherit_requested
                    );
                    assert_eq!(capture_acl_snapshot(&child_path)?, child_original);
                    super::super::directory_access::update(&path, &identity, false, true)?;
                    assert_eq!(capture_acl_snapshot(&path)?, original);
                    assert_eq!(capture_acl_snapshot(&child_path)?, child_original);
                    Ok(())
                })();
                drop(held);
                restore_acl_snapshot(&original).unwrap();
                fs::remove_dir_all(&root).unwrap();
                result.unwrap();
            }
        }

        #[test]
        fn directory_listing_preserves_children_and_removes_only_owned_permissions() {
            let root = unique_test_root("directory-listing");
            let child = root.join("child");
            fs::create_dir_all(&child).unwrap();
            let path = root.to_string_lossy();
            let child_path = child.to_string_lossy();
            let original = capture_acl_snapshot(&path).unwrap();
            let mut legacy_control = original.clone();
            legacy_control.dacl_auto_inherited = false;
            legacy_control.dacl_auto_inherit_requested = false;
            restore_acl_snapshot(&legacy_control).unwrap();
            let original = capture_acl_snapshot(&path).unwrap();
            let child_original = capture_acl_snapshot(&child_path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            super::super::directory_access::update(&path, &identity, true, false).unwrap();
            assert_eq!(capture_acl_snapshot(&child_path).unwrap(), child_original);
            assert_ne!(capture_acl_snapshot(&path).unwrap(), original);
            assert!(super::super::directory_access::update(&path, &identity, true, false).is_err());
            super::super::directory_access::update(&path, &identity, true, true).unwrap();
            super::super::directory_access::update(&path, &identity, false, true).unwrap();
            super::super::directory_access::update(&path, &identity, false, true).unwrap();
            assert_eq!(capture_acl_snapshot(&path).unwrap(), original);
            run_icacls(
                &path,
                &["/grant:r", &format!("*{identity}:RX"), "/Q"],
                "alter test grant",
            )
            .unwrap();
            let changed = capture_acl_snapshot(&path).unwrap();
            assert!(super::super::directory_access::update(&path, &identity, false, true).is_err());
            assert_eq!(capture_acl_snapshot(&path).unwrap(), changed);
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn runtime_directory_reconciliation_preserves_shared_paths_and_retries_after_rollback() {
            let installation_id = "fedcba9876543210fedcba98";
            let parent = unique_test_root("runtime-reconciliation");
            let ownership = parent.join(installation_id);
            let request_root = ownership.to_string_lossy();
            prepare_setup(installation_id, &request_root).unwrap();
            let empty = read_record(&journal_path(&ownership)).unwrap().unwrap();
            cancel_setup(installation_id, &request_root).unwrap();
            let shared = parent.join("shared");
            let first = shared.join("a");
            let second = shared.join("b");
            fs::create_dir_all(&first).unwrap();
            fs::create_dir_all(&second).unwrap();
            let snapshot = capture_acl_snapshot(&shared.to_string_lossy()).unwrap();
            let second_snapshot = capture_acl_snapshot(&second.to_string_lossy()).unwrap();
            // Exercise the ACL reconciliation boundary on owned temporary directories. Full profile
            // setup and WFP removal require the elevated integration suite; no drive ACL is changed here.
            let entry = |leaf: &Path| RuntimeDirectoryAccess {
                executable: leaf.join("bin/Rscript.exe").to_string_lossy().into_owned(),
                selected_executable: leaf.join("bin/Rscript.exe").to_string_lossy().into_owned(),
                directories: vec![
                    shared.to_string_lossy().into_owned(),
                    leaf.to_string_lossy().into_owned(),
                ],
            };
            let mut both = empty.clone();
            both.runtime_directory_access = vec![entry(&first), entry(&second)];
            reconcile_runtime_directories(&both, Some(&empty)).unwrap();
            let mut remaining = both.clone();
            remaining.runtime_directory_access.remove(0);
            reconcile_runtime_directories(&remaining, Some(&both)).unwrap();
            assert!(
                super::super::directory_access::is_granted(
                    &shared.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            assert!(
                super::super::directory_access::is_granted(
                    &second.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            assert!(
                !super::super::directory_access::is_granted(
                    &first.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            reconcile_runtime_directories(&empty, Some(&remaining)).unwrap();
            reconcile_runtime_directories(&empty, Some(&remaining)).unwrap();
            assert_eq!(
                capture_acl_snapshot(&shared.to_string_lossy()).unwrap(),
                snapshot
            );

            let missing = shared.join("z-missing");
            reconcile_runtime_directories(&both, Some(&empty)).unwrap();
            run_icacls(
                &second.to_string_lossy(),
                &["/grant:r", &format!("*{}:RX", empty.profile_sid), "/Q"],
                "alter cleanup test grant",
            )
            .unwrap();
            let changed_second = capture_acl_snapshot(&second.to_string_lossy()).unwrap();
            assert!(reconcile_runtime_directories(&empty, Some(&both)).is_err());
            assert!(
                !super::super::directory_access::is_granted(
                    &first.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            assert_eq!(
                capture_acl_snapshot(&second.to_string_lossy()).unwrap(),
                changed_second
            );
            restore_acl_snapshot(&second_snapshot).unwrap();
            super::super::directory_access::update(
                &second.to_string_lossy(),
                &empty.profile_sid,
                true,
                true,
            )
            .unwrap();
            reconcile_runtime_directories(&empty, Some(&both)).unwrap();
            assert_eq!(
                capture_acl_snapshot(&shared.to_string_lossy()).unwrap(),
                snapshot
            );
            assert_eq!(
                capture_acl_snapshot(&second.to_string_lossy()).unwrap(),
                second_snapshot
            );
            let mut interrupted = empty.clone();
            interrupted.runtime_directory_access = vec![entry(&first), entry(&missing)];
            assert!(reconcile_runtime_directories(&interrupted, Some(&empty)).is_err());
            assert!(
                super::super::directory_access::is_granted(
                    &first.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            rollback_runtime_directories(&interrupted, Some(&empty)).unwrap();
            assert_eq!(
                capture_acl_snapshot(&shared.to_string_lossy()).unwrap(),
                snapshot
            );
            assert!(
                !super::super::directory_access::is_granted(
                    &first.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            fs::create_dir_all(&missing).unwrap();
            reconcile_runtime_directories(&interrupted, Some(&empty)).unwrap();
            assert!(
                super::super::directory_access::is_granted(
                    &missing.to_string_lossy(),
                    &empty.profile_sid
                )
                .unwrap()
            );
            reconcile_runtime_directories(&empty, Some(&interrupted)).unwrap();
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn prepare_setup_does_not_create_profile_before_elevation() {
            let installation_id = "fedcba9876543210fedcba96";
            let parent = unique_test_root("prepare-setup");
            let root = parent.join(installation_id);
            let path = root.to_string_lossy().into_owned();

            prepare_setup(installation_id, &path).unwrap();
            let creating = read_record(&journal_path(&root)).unwrap().unwrap();
            let sid = profile_sid(&creating.profile_name).unwrap();
            let exists = profile_exists(sid.0).unwrap();
            cancel_setup(installation_id, &path).unwrap();
            fs::remove_dir_all(&parent).unwrap();

            assert!(!exists);
        }

        #[test]
        fn selected_r_access_upgrades_legacy_journal_and_cancellation_preserves_receipt() {
            let installation_id = "fedcba9876543210fedcba97";
            let parent = unique_test_root("legacy-runtime-access");
            let root = parent.join(installation_id);
            let request_root = root.to_string_lossy();
            prepare_setup(installation_id, &request_root).unwrap();
            let mut record = read_record(&journal_path(&root)).unwrap().unwrap();
            record.schema_version = 4;
            record.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &record).unwrap();
            fs::remove_file(journal_path(&root)).unwrap();
            let home = parent.join("R");
            fs::create_dir_all(home.join("bin/x64")).unwrap();
            fs::create_dir_all(home.join("etc")).unwrap();
            fs::create_dir_all(home.join("library")).unwrap();
            let executable = home.join("bin/x64/Rscript.exe");
            fs::write(&executable, b"test fixture; never executed").unwrap();
            prepare_runtime_access(
                installation_id,
                &request_root,
                &executable.to_string_lossy(),
                false,
                false,
            )
            .unwrap();
            let pending = read_record(&journal_path(&root)).unwrap().unwrap();
            assert_eq!(pending.schema_version, 5);
            assert_eq!(pending.runtime_directory_access.len(), 1);
            assert!(
                runtime_access_status(
                    installation_id,
                    &request_root,
                    &executable.to_string_lossy(),
                )
                .is_err(),
                "pending authorization must not report successful absent permissions"
            );
            let entry = &pending.runtime_directory_access[0];
            assert_eq!(
                entry.directories,
                r_installation_directories(Path::new(&entry.executable)).unwrap()
            );
            assert!(
                !entry
                    .directories
                    .contains(&home.to_string_lossy().into_owned())
            );
            let partial_directory = parent.to_string_lossy();
            super::super::directory_access::update(
                &partial_directory,
                &record.profile_sid,
                true,
                false,
            )
            .unwrap();
            assert!(cancel_setup(installation_id, &request_root).is_err());
            assert!(journal_path(&root).exists());
            assert!(receipt_path(&root).exists());
            super::super::directory_access::update(
                &partial_directory,
                &record.profile_sid,
                false,
                true,
            )
            .unwrap();
            cancel_setup(installation_id, &request_root).unwrap();
            assert_eq!(
                read_record(&receipt_path(&root))
                    .unwrap()
                    .unwrap()
                    .schema_version,
                4
            );
            assert!(!journal_path(&root).exists());
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn runtime_access_survives_command_recovery_and_stays_revoked_after_rollback() {
            for live_owner in [false, true] {
                for protected in [false, true] {
                    for interrupted in [false, true] {
                        let installation_id = "cccc1212cccc1212cccc1212";
                        let parent = unique_test_root("runtime-overlapping-snapshot");
                        let root = parent.join(installation_id);
                        prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
                        let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
                        previous.state = OwnershipState::Owned;
                        write_new_record(&receipt_path(&root), &previous).unwrap();
                        fs::remove_file(journal_path(&root)).unwrap();
                        let home = parent.join("R");
                        for directory in ["bin", "etc", "library"] {
                            fs::create_dir_all(home.join(directory)).unwrap();
                        }
                        let executable = home.join("bin/Rscript.exe");
                        fs::write(&executable, b"never executed").unwrap();
                        prepare_runtime_access(
                            installation_id,
                            &root.to_string_lossy(),
                            &executable.to_string_lossy(),
                            false,
                            true,
                        )
                        .unwrap();
                        let record = read_record(&journal_path(&root)).unwrap().unwrap();
                        run_icacls(
                            &parent.to_string_lossy(),
                            &["/deny", "*S-1-5-2:R", "/Q"],
                            "add unrelated network deny to fixture",
                        )
                        .unwrap();
                        run_icacls(
                            &parent.to_string_lossy(),
                            &["/grant:r", "*S-1-5-7:R", "/Q"],
                            "add unrelated anonymous allow to fixture",
                        )
                        .unwrap();
                        if protected {
                            run_icacls(
                                &parent.to_string_lossy(),
                                &["/inheritancelevel:d", "/Q"],
                                "protect fixture ACL",
                            )
                            .unwrap();
                        }
                        let mut snapshot = capture_acl_snapshot(&parent.to_string_lossy()).unwrap();
                        let original = snapshot.clone();
                        // The same directory can enter a command lease under another Windows spelling.
                        snapshot.path = format!(r"\\?\{}", snapshot.path);
                        let lease_id = new_lease_id().unwrap();
                        let capability_name = command_capability_name(installation_id, &lease_id);
                        let capability = CommandCapability::new(capability_name.clone()).unwrap();
                        let lease = AclLeaseRecord {
                            schema_version: ACL_LEASE_SCHEMA,
                            installation_id: installation_id.into(),
                            lease_id: lease_id.clone(),
                            owner_process_id: if live_owner {
                                unsafe { GetCurrentProcessId() }
                            } else {
                                u32::MAX
                            },
                            capability_name,
                            capability_sid: sid_text(capability.sid()).unwrap(),
                            grants: vec![AclLeaseGrant {
                                path: snapshot.path.clone(),
                                access: AclGrant::ModifyTree,
                                protected_boundary: false,
                            }],
                        };
                        write_acl_record(
                            &acl_directory(&root).join(format!("{lease_id}.json")),
                            &lease,
                        )
                        .unwrap();
                        write_acl_state(
                            &root,
                            &AclState {
                                schema_version: ACL_STATE_SCHEMA,
                                installation_id: installation_id.into(),
                                snapshots: vec![snapshot],
                                leases: vec![lease],
                                restricted_writes: BTreeSet::new(),
                            },
                        )
                        .unwrap();
                        // Reproduce the real ordering: the elevated helper grants this ancestor, then the
                        // unprivileged verifier recovers the old command snapshot before its probe.
                        super::super::directory_access::update(
                            &parent.to_string_lossy(),
                            &record.profile_sid,
                            true,
                            false,
                        )
                        .unwrap();
                        recover_acl_leases(installation_id, &root, false).unwrap();
                        let preserved = super::super::directory_access::is_granted(
                            &parent.to_string_lossy(),
                            &record.profile_sid,
                        )
                        .unwrap();
                        let retained =
                            read_acl_state(installation_id, &root)
                                .unwrap()
                                .is_some_and(|state| {
                                    state.leases.iter().any(|lease| lease.lease_id == lease_id)
                                });
                        if interrupted {
                            // Simulate process loss after removing the physical grant but before
                            // rollback could refresh the live baseline and remove its journal.
                            rollback_runtime_directories(&record, Some(&previous)).unwrap();
                            cancel_setup(installation_id, &root.to_string_lossy()).unwrap();
                        } else {
                            rollback_verified_runtime_access(
                                installation_id,
                                &root,
                                &record,
                                Some(&previous),
                            )
                            .unwrap();
                        }
                        // The journal is gone; another live command rebuild must not resurrect the grant.
                        recover_acl_leases(installation_id, &root, false).unwrap();
                        let resurrected = super::super::directory_access::is_granted(
                            &parent.to_string_lossy(),
                            &record.profile_sid,
                        )
                        .unwrap();
                        super::super::directory_access::update(
                            &parent.to_string_lossy(),
                            &record.profile_sid,
                            false,
                            true,
                        )
                        .unwrap();
                        release_acl_lease_locked(installation_id, &root, &lease_id).unwrap();
                        let restored = capture_acl_snapshot(&parent.to_string_lossy()).unwrap();
                        fs::remove_dir_all(&parent).unwrap();
                        assert_eq!(retained, live_owner);
                        assert_eq!(restored, original);
                        assert!(
                            preserved,
                            "recovering an old command snapshot removed the new runtime directory grant"
                        );
                        assert!(
                            !resurrected,
                            "a live command snapshot resurrected the rolled-back runtime grant"
                        );
                    }
                }
            }
        }

        #[test]
        fn runtime_snapshot_reconciliation_rejects_unowned_baseline_aces() {
            let installation_id = "dddd1212dddd1212dddd1212";
            let parent = unique_test_root("runtime-unowned-snapshot");
            let root = parent.join(installation_id);
            prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
            let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
            previous.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &previous).unwrap();
            fs::remove_file(journal_path(&root)).unwrap();
            let home = parent.join("R");
            for directory in ["bin", "etc", "library"] {
                fs::create_dir_all(home.join(directory)).unwrap();
            }
            let executable = home.join("bin/Rscript.exe");
            fs::write(&executable, b"never executed").unwrap();
            prepare_runtime_access(
                installation_id,
                &root.to_string_lossy(),
                &executable.to_string_lossy(),
                false,
                true,
            )
            .unwrap();
            let original = capture_acl_snapshot(&parent.to_string_lossy()).unwrap();
            for aces in [
                format!("(A;;FA;;;{})", previous.profile_sid),
                format!("(D;;0x120089;;;{})", previous.profile_sid),
                format!("(A;ID;0x120089;;;{})", previous.profile_sid),
                format!(
                    "(A;;0x120089;;;{0})(A;;0x120089;;;{0})",
                    previous.profile_sid
                ),
            ] {
                let mut snapshot = original.clone();
                snapshot.path = format!(r"\\?\{}", snapshot.path);
                snapshot.dacl_sddl.push_str(&aces);
                write_acl_state(
                    &root,
                    &AclState {
                        schema_version: ACL_STATE_SCHEMA,
                        installation_id: installation_id.into(),
                        snapshots: vec![snapshot],
                        leases: vec![],
                        restricted_writes: BTreeSet::new(),
                    },
                )
                .unwrap();
                let error =
                    refresh_owned_runtime_acl_snapshots(installation_id, &root).unwrap_err();
                assert!(format!("{error:#}").contains("Unowned runtime permissions"));
                assert_eq!(
                    capture_acl_snapshot(&parent.to_string_lossy()).unwrap(),
                    original
                );
            }
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn nested_optional_failure_preserves_independent_parent_and_child_grants() {
            for failure_at_boundary in [false, true] {
                let installation_id = "abab1212abab1212abab1232";
                let parent = unique_test_root("nested-optional-retry");
                let readable = parent.join("readable");
                let writable = readable.join("writable");
                let nested = writable.join("nested");
                let protected = writable.join(".git");
                fs::create_dir_all(&nested).unwrap();
                fs::create_dir_all(&protected).unwrap();
                let root = parent.join(installation_id);
                let id = new_lease_id().unwrap();
                let capability =
                    CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
                let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                    "executable": "unused", "arguments": [], "cwd": parent,
                    "readOnlyRoots": [], "readWriteRoots": [], "deniedReadRoots": [],
                    "optionalReadOnlyRoots": [readable, nested],
                    "optionalReadWriteRoots": [writable], "deniedWriteRoots": [protected]
                }))
                .unwrap();
                let failure_path = if failure_at_boundary {
                    &protected
                } else {
                    &writable
                }
                .to_string_lossy()
                .into_owned();
                AFTER_ACL_GRANT.with(|hook| {
                    *hook.borrow_mut() = Some(Box::new(move |_| {
                        Err(anyhow::anyhow!("injected nested write failure")
                            .context(AclPathFailure(failure_path)))
                    }))
                });
                let mut lease =
                    AclLease::acquire(installation_id, &root, id, &capability, &spec).unwrap();
                let grants = lease.record.grants.clone();
                lease.release().unwrap();
                fs::remove_dir_all(&parent).unwrap();
                for path in [&readable, &nested] {
                    assert!(grants.iter().any(|grant| paths_equal(&grant.path, path)
                        && grant.access == AclGrant::ReadOnlyTree));
                }
                assert!(
                    !grants
                        .iter()
                        .any(|grant| paths_equal(&grant.path, &writable)
                            && grant.access == AclGrant::ModifyTree)
                );
            }
        }

        #[test]
        fn optional_acl_failure_rolls_back_before_retry_and_stops_on_incomplete_rollback() {
            use std::cell::{Cell, RefCell};
            use std::os::windows::fs::OpenOptionsExt;
            use std::rc::Rc;

            for block_rollback in [false, true] {
                let installation_id = "abab1212abab1212abab1231";
                let parent = unique_test_root("optional-rollback");
                let required = parent.join("required");
                let optional = parent.join("optional");
                fs::create_dir_all(&required).unwrap();
                fs::create_dir_all(&optional).unwrap();
                let before = capture_acl_snapshot(&optional.to_string_lossy()).unwrap();
                let root = parent.join(installation_id);
                let id = new_lease_id().unwrap();
                let receipt = acl_directory(&root).join(format!("{id}.json"));
                let capability =
                    CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
                let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                    "executable": "unused", "arguments": [], "cwd": parent,
                    "readOnlyRoots": [], "readWriteRoots": [required], "deniedReadRoots": [],
                    "optionalReadWriteRoots": [optional], "deniedWriteRoots": []
                }))
                .unwrap();
                let calls = Rc::new(Cell::new(0));
                let locked_receipt = Rc::new(RefCell::new(None));
                let (calls_hook, lock_hook, before_hook, optional_hook) = (
                    calls.clone(),
                    locked_receipt.clone(),
                    before.clone(),
                    optional.clone(),
                );
                AFTER_ACL_GRANT.with(|hook| {
                    *hook.borrow_mut() = Some(Box::new(move |record| {
                        calls_hook.set(calls_hook.get() + 1);
                        assert!(receipt.exists());
                        assert!(
                            capture_acl_snapshot(&optional_hook.to_string_lossy())?
                                .dacl_sddl
                                .contains(&record.capability_sid)
                        );
                        if block_rollback {
                            // Actual Windows sharing failure during rollback receipt removal.
                            *lock_hook.borrow_mut() =
                                Some(OpenOptions::new().read(true).share_mode(3).open(&receipt)?);
                        }
                        let failure_path = optional_hook.to_string_lossy().into_owned();
                        AFTER_ACL_GRANT.with(|hook| {
                            *hook.borrow_mut() = Some(Box::new(move |_| {
                                calls_hook.set(calls_hook.get() + 1);
                                assert_eq!(
                                    capture_acl_snapshot(&optional_hook.to_string_lossy())?,
                                    before_hook
                                );
                                Ok(())
                            }))
                        });
                        Err(anyhow::anyhow!("injected late ACL failure")
                            .context(AclPathFailure(failure_path)))
                    }))
                });
                let result =
                    AclLease::acquire(installation_id, &root, id.clone(), &capability, &spec);
                AFTER_ACL_GRANT.with(|hook| hook.borrow_mut().take());
                if block_rollback {
                    let error = result.err().expect("incomplete rollback must abort");
                    assert!(error.downcast_ref::<AclRollbackIncomplete>().is_some());
                    assert_eq!(calls.get(), 1);
                    assert!(acl_directory(&root).join(format!("{id}.json")).exists());
                    locked_receipt.borrow_mut().take();
                    recover_acl_leases(installation_id, &root, true).unwrap();
                } else {
                    let mut lease = result.unwrap();
                    assert_eq!(calls.get(), 2);
                    let state = read_acl_state(installation_id, &root).unwrap().unwrap();
                    let receipts = read_acl_lease_receipts(installation_id, &root).unwrap();
                    assert_eq!(receipts[&id].1, state.leases[0]);
                    assert!(
                        lease
                            .record
                            .grants
                            .iter()
                            .any(|grant| paths_equal(&grant.path, &required))
                    );
                    assert!(
                        !lease
                            .record
                            .grants
                            .iter()
                            .any(|grant| paths_equal(&grant.path, &optional))
                    );
                    assert!(
                        !state
                            .snapshots
                            .iter()
                            .any(|snapshot| paths_equal(&snapshot.path, &optional))
                    );
                    lease.release().unwrap();
                }
                assert_eq!(
                    capture_acl_snapshot(&optional.to_string_lossy()).unwrap(),
                    before
                );
                assert!(
                    read_acl_lease_receipts(installation_id, &root)
                        .unwrap()
                        .is_empty()
                );
                fs::remove_dir_all(&parent).unwrap();
            }
        }

        #[test]
        fn optional_writable_roots_preserve_usable_grants_and_required_failures() {
            let installation_id = "abab1212abab1212abab1230";
            let parent = unique_test_root("optional-writable-roots");
            let writable = parent.join("writable");
            let protected = writable.join(".git");
            let readable = parent.join("readable");
            let denied = parent.join("denied");
            fs::create_dir_all(&protected).unwrap();
            fs::create_dir_all(&readable).unwrap();
            fs::create_dir_all(&denied).unwrap();
            let root = parent.join(installation_id);
            let missing = parent.join("missing");
            let id = new_lease_id().unwrap();
            let capability =
                CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
            let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                "executable": "unused", "arguments": [], "cwd": parent,
                "readOnlyRoots": [], "readWriteRoots": [], "deniedReadRoots": [denied],
                "optionalReadOnlyRoots": [readable, denied],
                "optionalReadWriteRoots": [missing, writable, denied],
                "deniedWriteRoots": [protected]
            }))
            .unwrap();
            let before = capture_acl_snapshot(&writable.to_string_lossy()).unwrap();
            let mut lease =
                AclLease::acquire(installation_id, &root, id, &capability, &spec).unwrap();
            let grants = lease.record.grants.clone();
            lease.release().unwrap();
            assert_eq!(
                capture_acl_snapshot(&writable.to_string_lossy()).unwrap(),
                before
            );
            let required: LaunchSpec = serde_json::from_value(serde_json::json!({
                "executable": "unused", "arguments": [], "cwd": parent,
                "readOnlyRoots": [], "readWriteRoots": [missing], "deniedReadRoots": [],
                "deniedWriteRoots": [], "optionalReadWriteRoots": [missing]
            }))
            .unwrap();
            assert!(
                AclLease::acquire(
                    installation_id,
                    &root,
                    new_lease_id().unwrap(),
                    &capability,
                    &required
                )
                .is_err()
            );
            fs::remove_dir_all(&parent).unwrap();
            assert!(
                grants
                    .iter()
                    .any(|grant| paths_equal(&grant.path, &readable)
                        && grant.access == AclGrant::ReadOnlyTree)
            );
            assert!(!grants.iter().any(|grant| paths_equal(&grant.path, &denied)));
            assert!(
                grants
                    .iter()
                    .any(|grant| paths_equal(&grant.path, &writable)
                        && grant.access == AclGrant::ModifyTree)
            );
            assert!(
                grants
                    .iter()
                    .any(|grant| paths_equal(&grant.path, &protected)
                        && grant.access == AclGrant::ReadOnlyTree
                        && grant.protected_boundary)
            );
            assert!(
                !grants
                    .iter()
                    .any(|grant| paths_equal(&grant.path, &missing))
            );
        }

        #[test]
        fn unavailable_optional_network_root_does_not_block_an_acl_lease() {
            let installation_id = "abab1212abab1212abab1214";
            let parent = unique_test_root("optional-network-root");
            fs::create_dir_all(&parent).unwrap();
            let root = parent.join(installation_id);
            let id = new_lease_id().unwrap();
            let capability =
                CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
            let spec = LaunchSpec {
                executable: "unused".into(),
                arguments: vec![],
                verbatim_arguments: false,
                cwd: parent.to_string_lossy().into_owned(),
                read_only_roots: vec![],
                optional_read_only_roots: vec![format!(r"\\127.0.0.1\os-missing-share-{id}")],
                optional_read_write_roots: vec![],
                read_write_roots: vec![],
                denied_read_roots: vec![],
                denied_write_roots: vec![],
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            };
            let result = AclLease::acquire(installation_id, &root, id, &capability, &spec)
                .and_then(|mut lease| lease.release());
            fs::remove_dir_all(&parent).unwrap();
            result.unwrap();
        }

        #[test]
        fn prepare_setup_recovers_after_empty_lease_receipt_delete_is_blocked() {
            use std::os::windows::fs::OpenOptionsExt;

            let installation_id = "abab1212abab1212abab1215";
            let parent = unique_test_root("locked-empty-lease-retry");
            fs::create_dir_all(&parent).unwrap();
            let root = parent.join(installation_id);
            let id = new_lease_id().unwrap();
            let capability =
                CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
            let spec: LaunchSpec = serde_json::from_value(serde_json::json!({
                "executable": "unused", "arguments": [], "cwd": parent,
                "readOnlyRoots": [], "readWriteRoots": [], "deniedReadRoots": [],
                "deniedWriteRoots": []
            }))
            .unwrap();
            let mut lease =
                AclLease::acquire(installation_id, &root, id.clone(), &capability, &spec).unwrap();
            // Real Windows sharing semantics: reads and writes remain possible, deletion does not.
            let occupied = OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(acl_directory(&root).join(format!("{id}.json")))
                .unwrap();
            let failure = lease.release().unwrap_err();
            assert!(format!("{failure:#}").contains("remove ACL lease"));
            drop(lease);
            drop(occupied);

            // The public retry entry point must recover once the external file handle is gone.
            let retry = prepare_setup(installation_id, &root.to_string_lossy());
            fs::remove_dir_all(&parent).unwrap();
            retry.expect("setup retry must recover after receipt deletion is unblocked");
        }

        #[test]
        fn prepare_setup_retries_interrupted_empty_lease_recovery() {
            use std::os::windows::fs::OpenOptionsExt;

            let installation_id = "abab1212abab1212abab1216";
            let parent = unique_test_root("locked-dead-lease-recovery");
            let root = parent.join(installation_id);
            let id = new_lease_id().unwrap();
            let name = command_capability_name(installation_id, &id);
            let capability = CommandCapability::new(name.clone()).unwrap();
            let receipt = AclLeaseRecord {
                schema_version: ACL_LEASE_SCHEMA,
                installation_id: installation_id.into(),
                lease_id: id.clone(),
                // Windows process IDs are aligned, so this cannot identify a live owner.
                owner_process_id: u32::MAX,
                capability_name: name,
                capability_sid: sid_text(capability.sid()).unwrap(),
                grants: vec![],
            };
            write_acl_state(
                &root,
                &AclState {
                    schema_version: ACL_STATE_SCHEMA,
                    installation_id: installation_id.into(),
                    snapshots: vec![],
                    leases: vec![receipt.clone()],
                    restricted_writes: BTreeSet::new(),
                },
            )
            .unwrap();
            let receipt_path = acl_directory(&root).join(format!("{id}.json"));
            write_acl_record(&receipt_path, &receipt).unwrap();
            let occupied = OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&receipt_path)
                .unwrap();
            let failure = prepare_setup(installation_id, &root.to_string_lossy()).unwrap_err();
            assert!(format!("{failure:#}").contains("remove ACL lease"));
            drop(occupied);

            let retry = prepare_setup(installation_id, &root.to_string_lossy());
            let receipts_removed = !receipt_path.exists();
            let state_removed = !acl_state_path(&root).exists();
            fs::remove_dir_all(&parent).unwrap();
            retry.expect("setup retry must finish interrupted lease recovery");
            assert!(receipts_removed && state_removed);
        }

        #[test]
        fn prepare_setup_does_not_adopt_historical_orphan_receipts() {
            let installation_id = "abab1212abab1212abab1217";
            let parent = unique_test_root("missing-acl-state-orphan");
            let root = parent.join(installation_id);
            let id = new_lease_id().unwrap();
            let name = command_capability_name(installation_id, &id);
            let capability = CommandCapability::new(name.clone()).unwrap();
            let receipt = AclLeaseRecord {
                schema_version: ACL_LEASE_SCHEMA,
                installation_id: installation_id.into(),
                lease_id: id.clone(),
                owner_process_id: u32::MAX,
                capability_name: name,
                capability_sid: sid_text(capability.sid()).unwrap(),
                grants: vec![],
            };
            let receipt_path = acl_directory(&root).join(format!("{id}.json"));
            write_acl_record(&receipt_path, &receipt).unwrap();
            let before = fs::read(&receipt_path).unwrap();
            let failure = prepare_setup(installation_id, &root.to_string_lossy()).unwrap_err();
            let after = fs::read(&receipt_path).unwrap();
            let state_created = acl_state_path(&root).exists();
            fs::remove_dir_all(&parent).unwrap();
            assert!(format!("{failure:#}").contains("ACL state is missing"));
            assert_eq!(before, after);
            assert!(!state_created);
        }

        #[test]
        fn inspect_acl_leases_reports_orphan_receipts_without_state() {
            let installation_id = "abab1212abab1212abab1218";
            let parent = unique_test_root("inspect-missing-acl-state-orphan");
            let root = parent.join(installation_id);
            let id = new_lease_id().unwrap();
            let name = command_capability_name(installation_id, &id);
            let capability = CommandCapability::new(name.clone()).unwrap();
            let grant_path = parent.join("workspace");
            fs::create_dir_all(&grant_path).unwrap();
            let receipt = AclLeaseRecord {
                schema_version: ACL_LEASE_SCHEMA,
                installation_id: installation_id.into(),
                lease_id: id.clone(),
                owner_process_id: u32::MAX,
                capability_name: name,
                capability_sid: sid_text(capability.sid()).unwrap(),
                grants: vec![AclLeaseGrant {
                    path: grant_path.to_string_lossy().into_owned(),
                    access: AclGrant::ReadOnlyTree,
                    protected_boundary: false,
                }],
            };
            let receipt_path = acl_directory(&root).join(format!("{id}.json"));
            write_acl_record(&receipt_path, &receipt).unwrap();

            let report = inspect_acl_leases_data(installation_id, &root.to_string_lossy()).unwrap();

            assert!(!report.acl_state_present);
            assert_eq!(report.receipts.len(), 1);
            assert_eq!(report.receipts[0].lease_id, id);
            assert!(!report.receipts[0].owner_process_running);
            assert_eq!(report.receipts[0].capability_sid, receipt.capability_sid);
            assert_eq!(report.receipts[0].grants, receipt.grants);
            assert!(receipt_path.is_file());
            assert!(!acl_state_path(&root).exists());
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn live_appcontainer_downgrade_preserves_open_writer_and_denies_new_writes() -> Result<()> {
            use base64::Engine;

            struct TestProfile(Vec<u16>);
            impl Drop for TestProfile {
                fn drop(&mut self) {
                    unsafe { DeleteAppContainerProfile(PCWSTR(self.0.as_ptr())) }.unwrap();
                }
            }
            let installation_id = &new_resource_key()?[..24];
            let profile_name = format!("OpenScience.Test.{installation_id}");
            let name = wide(&profile_name);
            let label = PCWSTR(name.as_ptr());
            let _sid = OwnedSid(unsafe { CreateAppContainerProfile(label, label, label, None) }?);
            let _profile = TestProfile(name);
            let parent = unique_test_root("live-downgrade");
            let root = parent.join(installation_id);
            let data = parent.join("数据");
            let control = parent.join("control");
            fs::create_dir_all(&data)?;
            fs::create_dir_all(&control)?;
            let result = data.join("结果.csv");
            fs::write(&result, "")?;
            fs::write(data.join("replace.csv"), "replacement")?;
            let data_path = data.to_string_lossy().into_owned();
            let baseline = capture_acl_snapshot(&data_path)?;
            let run = |writer: bool| -> Result<u32> {
                let mut spec = policy_spec(vec![], vec![control.to_string_lossy().into_owned()], vec![], vec![]);
                if writer {
                    spec.optional_read_write_roots.push(data_path.clone());
                } else {
                    spec.optional_read_only_roots.push(data_path.clone());
                }
                let script = r#"
                    $ErrorActionPreference = 'Stop'
                    $folder = [IO.Path]::GetFullPath('..\数据')
                    $result = $folder + '\结果.csv'
                    function Denied($operation) {
                        try { & $operation } catch {
                            if ($_.Exception.GetBaseException() -is [UnauthorizedAccessException]) { return }
                            throw
                        }
                        throw "Unexpected write: $operation"
                    }
                    if ($writer) {
                        $file = [IO.File]::Open($result, 'Open', 'Write', 'ReadWrite, Delete')
                        $file.WriteByte(65)
                        $file.Flush()
                        [IO.File]::WriteAllText('ready', "$PID")
                        while (![IO.File]::Exists('continue')) { [Threading.Thread]::Sleep(20) }
                        $file.WriteByte(66)
                        $file.Flush()
                        Denied { [IO.File]::Open($result, 'Open', 'Write', 'ReadWrite, Delete').Dispose() }
                        $file.Dispose()
                    }
                    Denied { [IO.File]::OpenWrite($result).Dispose() }
                    Denied { [IO.File]::WriteAllText($folder + '\new.csv', 'new') }
                    Denied { [IO.File]::WriteAllText($result, 'overwrite') }
                    Denied { [IO.File]::Delete($result) }
                    Denied { [IO.File]::Move($result, $folder + '\moved.csv') }
                    Denied { [IO.File]::Replace($folder + '\replace.csv', $result, $folder + '\backup.csv') }
                    [IO.File]::WriteAllText("done-$writer", "$PID|$([IO.File]::ReadAllText($result))")
                    if ($writer) {
                        while (![IO.File]::Exists('finish')) { [Threading.Thread]::Sleep(20) }
                        Denied { [IO.File]::OpenWrite($result).Dispose() }
                        Denied { [IO.File]::WriteAllText($folder + '\new.csv', 'new') }
                    }
                "#;
                let code = format!("$writer = ${writer}\n{script}");
                let encoded = base64::engine::general_purpose::STANDARD.encode(
                    code.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>(),
                );
                spec.executable = Path::new(&std::env::var_os("SystemRoot").unwrap())
                    .join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
                    .to_string_lossy().into_owned();
                spec.cwd = control.to_string_lossy().into_owned();
                spec.arguments = vec!["-NoProfile".into(), "-NonInteractive".into(), "-EncodedCommand".into(), encoded];
                let lock = OperationLock::acquire(installation_id)?;
                let sid = profile_sid(&profile_name)?;
                let id = new_lease_id()?;
                let mut capability = CommandCapability::new(command_capability_name(installation_id, &id))?;
                let mut lease = AclLease::acquire(installation_id, &root, id, &capability, &spec)?;
                let exit = launch_child(&spec, sid.0, &mut capability, lock, 20_000, None);
                lease.release()?;
                exit
            };
            std::thread::scope(|scope| -> Result<()> {
                let writer = scope.spawn(|| run(true));
                while !control.join("ready").exists() && !writer.is_finished() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                if writer.is_finished() {
                    bail!("writer exited before downgrade: {:?}", writer.join().unwrap());
                }
                assert_eq!(fs::read_to_string(&result)?, "A");
                let state = read_acl_state(installation_id, &root)?.unwrap();
                let [lease] = state.leases.as_slice() else { bail!("expected one writer") };
                let restrict = |id: &str, path: &str| {
                    restrict_folder_writes(installation_id, &root.to_string_lossy(), id, path)
                };
                assert!(restrict(&new_lease_id()?, &data_path).is_err());
                assert!(restrict(&lease.lease_id, &parent.to_string_lossy()).is_err());
                restrict(&lease.lease_id, &data_path)?;
                recover_acl_leases(installation_id, &root, false)?;
                restrict(&lease.lease_id, &data_path)?;
                fs::write(data.join("external.csv"), "outside")?;
                fs::write(control.join("continue"), "")?;
                while !control.join("done-True").exists() && !writer.is_finished() {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                if writer.is_finished() {
                    bail!("writer exited during downgrade: {:?}", writer.join().unwrap());
                }
                let reader = run(false);
                fs::write(control.join("finish"), "")?;
                assert_eq!(writer.join().unwrap()?, 0);
                assert_eq!(reader?, 0);
                Ok(())
            })?;
            let pid = fs::read_to_string(control.join("ready"))?;
            assert_eq!(fs::read_to_string(control.join("done-True"))?, format!("{pid}|AB"));
            assert!(fs::read_to_string(control.join("done-False"))?.ends_with("|AB"));
            assert_eq!(fs::read_to_string(&result)?, "AB");
            assert_eq!(fs::read_to_string(data.join("replace.csv"))?, "replacement");
            assert_eq!(fs::read_to_string(data.join("external.csv"))?, "outside");
            assert!(!data.join("new.csv").exists());
            assert_eq!(capture_acl_snapshot(&data_path)?.dacl_sddl, baseline.dacl_sddl);
            fs::remove_dir_all(parent)?;
            Ok(())
        }

        #[test]
        fn changing_another_lease_never_revokes_a_live_runtime_grant() {
            use std::sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            };
            let installation_id = "abab1212abab1212abab1220";
            let parent = unique_test_root("continuous-runtime-access");
            let root = parent.join(installation_id);
            let directory = parent.join("runtime");
            fs::create_dir_all(&directory).unwrap();
            for index in 0..200 {
                fs::write(directory.join(format!("module-{index}.py")), b"fixture").unwrap();
            }
            let spec = LaunchSpec {
                executable: "unused".into(),
                arguments: vec![],
                verbatim_arguments: false,
                cwd: parent.to_string_lossy().into_owned(),
                read_only_roots: vec![directory.to_string_lossy().into_owned()],
                optional_read_only_roots: vec![],
                optional_read_write_roots: vec![],
                read_write_roots: vec![],
                denied_read_roots: vec![],
                denied_write_roots: vec![],
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            };
            let first_id = new_lease_id().unwrap();
            let first = CommandCapability::new(command_capability_name(installation_id, &first_id))
                .unwrap();
            let mut live =
                AclLease::acquire(installation_id, &root, first_id, &first, &spec).unwrap();
            let sid = live.record.capability_sid.clone();
            let path = directory.to_string_lossy().into_owned();
            assert!(
                capture_acl_snapshot(&path)
                    .unwrap()
                    .dacl_sddl
                    .contains(&sid)
            );
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let reader = std::thread::spawn(move || {
                let mut missing = false;
                while !stopping.load(Ordering::Acquire) {
                    missing |= !capture_acl_snapshot(&path)
                        .unwrap()
                        .dacl_sddl
                        .contains(&sid);
                }
                missing
            });
            let second_id = new_lease_id().unwrap();
            let second =
                CommandCapability::new(command_capability_name(installation_id, &second_id))
                    .unwrap();
            let result = AclLease::acquire(installation_id, &root, second_id, &second, &spec)
                .and_then(|mut lease| lease.release());
            stop.store(true, Ordering::Release);
            let missing = reader.join().unwrap();
            live.release().unwrap();
            fs::remove_dir_all(parent).unwrap();
            result.unwrap();
            assert!(
                !missing,
                "another lease temporarily revoked the live runtime capability"
            );
        }

        #[test]
        fn empty_command_lease_does_not_rebuild_a_live_filesystem_lease() {
            let installation_id = "abab1212abab1212abab1213";
            let parent = unique_test_root("empty-command-lease");
            let root = parent.join(installation_id);
            let directory = parent.join("live-runtime");
            fs::create_dir_all(&directory).unwrap();
            let make_capability = || {
                let id = new_lease_id().unwrap();
                let capability =
                    CommandCapability::new(command_capability_name(installation_id, &id)).unwrap();
                (id, capability)
            };
            let spec = LaunchSpec {
                executable: "unused".into(),
                arguments: vec![],
                verbatim_arguments: false,
                cwd: parent.to_string_lossy().into_owned(),
                read_only_roots: vec![directory.to_string_lossy().into_owned()],
                optional_read_only_roots: Vec::new(),
                optional_read_write_roots: vec![],
                read_write_roots: vec![],
                denied_read_roots: vec![],
                denied_write_roots: vec![],
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            };
            let (id, capability) = make_capability();
            let mut live =
                AclLease::acquire(installation_id, &root, id, &capability, &spec).unwrap();
            let before = fs::read(acl_state_path(&root)).unwrap();
            // A live process may retain its receipt after its data directory disappears.
            // An unrelated network probe must not try to re-grant that directory.
            fs::remove_dir(&directory).unwrap();
            recover_acl_leases(installation_id, &root, false).unwrap();
            assert_eq!(fs::read(acl_state_path(&root)).unwrap(), before);
            let empty = LaunchSpec {
                read_only_roots: vec![],
                optional_read_only_roots: Vec::new(),
                optional_read_write_roots: vec![],
                ..spec
            };
            let (id, empty_capability) = make_capability();
            let mut probe =
                AclLease::acquire(installation_id, &root, id, &empty_capability, &empty).unwrap();
            probe.release().unwrap();
            assert_eq!(fs::read(acl_state_path(&root)).unwrap(), before);
            fs::create_dir(&directory).unwrap();

            // A granted lease can stop after removing its state entry but before restoring
            // ACLs. A different empty lease must preserve that interrupted removal's snapshot.
            let (id, second_capability) = make_capability();
            let mut second_probe =
                AclLease::acquire(installation_id, &root, id, &second_capability, &empty).unwrap();
            let mut interrupted = read_acl_state(installation_id, &root).unwrap().unwrap();
            // Ancestor snapshots can name shared AppData directories changed by parallel tests.
            // Simulate the interrupted grant only on this test's private runtime directory.
            let baseline = interrupted
                .snapshots
                .iter()
                .find(|snapshot| paths_equal(&snapshot.path, &directory))
                .expect("private runtime ACL snapshot")
                .clone();
            apply_acl_grant(
                &baseline.path,
                &live.record.capability_sid,
                AclGrant::ReadOnlyTree,
            )
            .unwrap();
            assert_ne!(capture_acl_snapshot(&baseline.path).unwrap(), baseline);
            interrupted
                .leases
                .retain(|lease| lease.lease_id != live.record.lease_id);
            write_acl_state(&root, &interrupted).unwrap();
            second_probe.release().unwrap();
            assert_eq!(
                read_acl_state(installation_id, &root)
                    .unwrap()
                    .unwrap()
                    .snapshots,
                interrupted.snapshots
            );
            recover_acl_leases(installation_id, &root, false).unwrap();
            assert_eq!(capture_acl_snapshot(&baseline.path).unwrap(), baseline);
            live.release().unwrap();
            fs::remove_dir_all(parent).unwrap();
        }

        #[test]
        fn r_verification_recovers_dead_command_leases_before_acquiring_its_lease() {
            let installation_id = "abab1212abab1212abab1212";
            let parent = unique_test_root("verification-stale-lease");
            let root = parent.join(installation_id);
            prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
            let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
            previous.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &previous).unwrap();
            fs::remove_file(journal_path(&root)).unwrap();
            let receipt_before = fs::read(receipt_path(&root)).unwrap();
            let home = parent.join("R");
            for directory in ["bin", "etc", "library"] {
                fs::create_dir_all(home.join(directory)).unwrap();
            }
            let executable = home.join("bin/Rscript.exe");
            fs::write(&executable, b"invalid executable; never runs user code").unwrap();
            prepare_runtime_access(
                installation_id,
                &root.to_string_lossy(),
                &executable.to_string_lossy(),
                false,
                true,
            )
            .unwrap();
            let missing = parent.join("old-kernel-figures");
            fs::create_dir(&missing).unwrap();
            let snapshot = capture_acl_snapshot(&missing.to_string_lossy()).unwrap();
            fs::remove_dir(&missing).unwrap();
            let lease_id = new_lease_id().unwrap();
            let capability_name = command_capability_name(installation_id, &lease_id);
            let capability = CommandCapability::new(capability_name.clone()).unwrap();
            // Windows process IDs are aligned; this nonzero identity cannot name a live process.
            let stale = AclLeaseRecord {
                schema_version: ACL_LEASE_SCHEMA,
                installation_id: installation_id.into(),
                lease_id: lease_id.clone(),
                owner_process_id: u32::MAX,
                capability_name,
                capability_sid: sid_text(capability.sid()).unwrap(),
                grants: vec![AclLeaseGrant {
                    path: missing.to_string_lossy().into_owned(),
                    access: AclGrant::ModifyTree,
                    protected_boundary: false,
                }],
            };
            write_acl_record(
                &acl_directory(&root).join(format!("{lease_id}.json")),
                &stale,
            )
            .unwrap();
            write_acl_state(
                &root,
                &AclState {
                    schema_version: ACL_STATE_SCHEMA,
                    installation_id: installation_id.into(),
                    snapshots: vec![snapshot],
                    leases: vec![stale],
                    restricted_writes: BTreeSet::new(),
                },
            )
            .unwrap();
            let ticket =
                format!("{}{}", new_lease_id().unwrap(), new_lease_id().unwrap()).replace('-', "");
            let verifier = Handle(
                unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        GetCurrentProcessId(),
                    )
                }
                .unwrap(),
            );
            let mut pipe = create_verification_pipe(&ticket, verifier.0).unwrap();
            let server = std::thread::spawn(move || {
                let started = Instant::now();
                while unsafe { ConnectNamedPipe(pipe_handle(&pipe), None) }
                    .is_err_and(|e| e.code() != ERROR_PIPE_CONNECTED.to_hresult())
                {
                    assert!(started.elapsed() < Duration::from_secs(10));
                    std::thread::sleep(Duration::from_millis(10));
                }
                pipe.write_all(b"ready\n").unwrap();
                assert_eq!(
                    read_verification_message(&mut pipe, || true).unwrap(),
                    "rollback"
                );
            });
            let result = verify_runtime_access(
                installation_id,
                &root.to_string_lossy(),
                &ticket,
                unsafe { GetCurrentProcessId() },
                LaunchSpec {
                    executable: executable.to_string_lossy().into_owned(),
                    arguments: vec![
                        "--vanilla".into(),
                        "-e".into(),
                        R_VERIFICATION_SCRIPT.into(),
                    ],
                    verbatim_arguments: false,
                    cwd: parent.to_string_lossy().into_owned(),
                    read_only_roots: vec![],
                    optional_read_only_roots: Vec::new(),
                    optional_read_write_roots: vec![],
                    read_write_roots: vec![],
                    denied_read_roots: vec![],
                    denied_write_roots: vec![],
                    termination_proof_path: None,
                    termination_proof_token: None,
                    termination_request_path: None,
                    shell_control_pipe: None,
                },
            );
            server.join().unwrap();
            let error = format!("{:#}", result.unwrap_err());
            let stale_remains = acl_directory(&root)
                .join(format!("{lease_id}.json"))
                .exists();
            assert_eq!(fs::read(receipt_path(&root)).unwrap(), receipt_before);
            recover_acl_leases(installation_id, &root, false).unwrap();
            fs::remove_dir_all(&parent).unwrap();
            assert!(
                !stale_remains,
                "verification must recover the dead lease before applying ACLs: {error}"
            );
            assert!(
                error.contains("create AppContainer process"),
                "must reach the controlled invalid executable: {error}"
            );
        }

        #[test]
        fn verified_journal_blocks_launch_and_repairs_by_rolling_back_not_committing() {
            let installation_id = "aabbccddeeff001122334455";
            let parent = unique_test_root("verified-r-recovery");
            let root = parent.join(installation_id);
            let request_root = root.to_string_lossy();
            prepare_setup(installation_id, &request_root).unwrap();
            let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
            previous.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &previous).unwrap();
            fs::remove_file(journal_path(&root)).unwrap();
            let receipt_before = fs::read(receipt_path(&root)).unwrap();
            let home = parent.join("R");
            for directory in ["bin", "etc", "library"] {
                fs::create_dir_all(home.join(directory)).unwrap();
            }
            let executable = home.join("bin/Rscript.exe");
            fs::write(&executable, b"never executed").unwrap();
            prepare_runtime_access(
                installation_id,
                &request_root,
                &executable.to_string_lossy(),
                false,
                true,
            )
            .unwrap();
            let pending = read_record(&journal_path(&root)).unwrap().unwrap();
            assert_eq!(pending.schema_version, 6);
            assert!(pending.pending_runtime_access.is_some());
            validate_record(&pending, installation_id).unwrap();
            let mut invalid_completed = pending.clone();
            invalid_completed.state = OwnershipState::Owned;
            assert!(validate_record(&invalid_completed, installation_id).is_err());
            let spec = LaunchSpec {
                executable: executable.to_string_lossy().into_owned(),
                arguments: vec![
                    "--vanilla".into(),
                    "-e".into(),
                    R_VERIFICATION_SCRIPT.into(),
                ],
                verbatim_arguments: false,
                cwd: parent.to_string_lossy().into_owned(),
                read_only_roots: vec![],
                optional_read_only_roots: Vec::new(),
                optional_read_write_roots: vec![],
                read_write_roots: vec![],
                denied_read_roots: vec![],
                denied_write_roots: vec![],
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            };
            validate_runtime_verification(pending.pending_runtime_access.as_ref().unwrap(), &spec)
                .unwrap();
            assert!(
                format!(
                    "{:#}",
                    launch(installation_id, &request_root, spec).unwrap_err()
                )
                .contains("setup is incomplete")
            );
            // The elevated helper is live before its verification lease exists. Recovery must
            // not mistake that interval for an abandoned transaction.
            let transaction_name = wide(&format!("{OPERATION_MUTEX}.RAccess.{installation_id}"));
            let transaction = Handle(
                unsafe { CreateMutexW(None, true, PCWSTR(transaction_name.as_ptr())) }.unwrap(),
            );
            let repair_root = request_root.to_string();
            let concurrent_repair =
                std::thread::spawn(move || setup_network(installation_id, &repair_root))
                    .join()
                    .unwrap();
            unsafe { ReleaseMutex(transaction.0) }.unwrap();
            drop(transaction);
            assert!(
                concurrent_repair.is_err(),
                "repair must not roll back a live transaction before its lease starts"
            );
            assert!(journal_path(&root).exists());
            // Model a helper crash after only this owned fixture ancestor was changed. No OS or
            // user runtime path is granted by this test, and repair must keep the old receipt.
            let ancestor = parent.to_string_lossy();
            let original_acl = capture_acl_snapshot(&ancestor).unwrap();
            super::super::directory_access::update(&ancestor, &pending.profile_sid, true, false)
                .unwrap();
            assert!(cancel_setup(installation_id, &request_root).is_err());
            setup_network(installation_id, &request_root).unwrap();
            assert!(!journal_path(&root).exists());
            assert_eq!(fs::read(receipt_path(&root)).unwrap(), receipt_before);
            assert_eq!(capture_acl_snapshot(&ancestor).unwrap(), original_acl);
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn cancellation_while_waiting_for_commit_lock_preserves_previous_receipt() {
            use std::os::windows::process::CommandExt;
            let installation_id = "abcdabcdabcdabcdabcdabcd";
            let parent = unique_test_root("verification-cancel-at-commit");
            let root = parent.join(installation_id);
            prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
            let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
            previous.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &previous).unwrap();
            fs::remove_file(journal_path(&root)).unwrap();
            let original = fs::read(receipt_path(&root)).unwrap();
            let home = parent.join("R");
            for directory in ["bin", "etc", "library"] {
                fs::create_dir_all(home.join(directory)).unwrap();
            }
            let executable = home.join("bin/Rscript.exe");
            fs::write(&executable, b"never executed").unwrap();
            prepare_runtime_access(
                installation_id,
                &root.to_string_lossy(),
                &executable.to_string_lossy(),
                false,
                true,
            )
            .unwrap();
            let pending = read_record(&journal_path(&root)).unwrap().unwrap();
            let mut verifier = Command::new("powershell.exe")
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Start-Sleep -Seconds 30",
                ])
                .creation_flags(0x08000000)
                .spawn()
                .unwrap();
            let verifier_handle = verifier.as_raw_handle() as usize;
            let owner = Handle(
                unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, GetCurrentProcessId()) }.unwrap(),
            );
            let owner_handle = owner.0.0 as usize;
            let held_lock = OperationLock::acquire(installation_id).unwrap();
            let finish_root = root.clone();
            let (started, waiting) = std::sync::mpsc::channel();
            let completion = std::thread::spawn(move || {
                started.send(()).unwrap();
                complete_runtime_verification(
                    installation_id,
                    &finish_root,
                    pending,
                    &previous,
                    Ok(()),
                    HANDLE(verifier_handle as *mut _),
                    HANDLE(owner_handle as *mut _),
                )
            });
            waiting.recv().unwrap();
            verifier.kill().unwrap();
            verifier.wait().unwrap();
            drop(held_lock);
            let result = completion.join().unwrap();
            let receipt_after = fs::read(receipt_path(&root)).unwrap();
            fs::remove_dir_all(&parent).unwrap();
            assert!(
                result.is_err(),
                "a verifier cancelled before commit must not leave a successful authorization"
            );
            assert_eq!(receipt_after, original);
        }

        #[test]
        fn verified_journal_requires_a_valid_owned_verifier_lease_identity() {
            let installation_id = "123412341234123412341234";
            let parent = unique_test_root("verification-schema");
            let root = parent.join(installation_id);
            prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
            let mut record = read_record(&journal_path(&root)).unwrap().unwrap();
            record.schema_version = 6;
            assert!(validate_record(&record, installation_id).is_err());
            record.pending_runtime_access = Some(PendingRuntimeAccess {
                executable: "unowned.exe".into(),
                lease_id: "../other".into(),
            });
            assert!(validate_record(&record, installation_id).is_err());
            record.schema_version = 4;
            assert!(validate_record(&record, installation_id).is_err());
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn waiting_for_uac_ends_when_the_initiating_process_exits() {
            use std::os::windows::process::CommandExt;
            let mut owner = Command::new("powershell.exe")
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "Start-Sleep -Seconds 30",
                ])
                .creation_flags(0x08000000)
                .spawn()
                .unwrap();
            let owner_pid = owner.id();
            let stop = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                owner.kill().unwrap();
                owner.wait().unwrap();
            });
            let started = Instant::now();
            let ticket =
                format!("{}{}", new_lease_id().unwrap(), new_lease_id().unwrap()).replace('-', "");
            let result = verify_runtime_access(
                "unused",
                "unused",
                &ticket,
                owner_pid,
                LaunchSpec {
                    executable: "never-launched".into(),
                    arguments: vec![],
                    verbatim_arguments: false,
                    cwd: "unused".into(),
                    read_only_roots: vec![],
                    optional_read_only_roots: Vec::new(),
                    optional_read_write_roots: vec![],
                    read_write_roots: vec![],
                    denied_read_roots: vec![],
                    denied_write_roots: vec![],
                    termination_proof_path: None,
                    termination_proof_token: None,
                    termination_request_path: None,
                    shell_control_pipe: None,
                },
            );
            stop.join().unwrap();
            assert!(format!("{:#}", result.unwrap_err()).contains("R authorization owner exited"));
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn timed_out_probe_proves_job_termination_before_returning_failure() {
            let root = unique_test_root("r-timeout-proof");
            fs::create_dir_all(&root).unwrap();
            let proof = root.join("terminated.proof");
            let spec = LaunchSpec {
                executable: std::env::var("ComSpec").unwrap(),
                arguments: vec!["/d".into(), "/c".into(), "ping -n 30 127.0.0.1 >NUL".into()],
                verbatim_arguments: false,
                cwd: root.to_string_lossy().into_owned(),
                read_only_roots: vec![],
                optional_read_only_roots: Vec::new(),
                optional_read_write_roots: vec![],
                read_write_roots: vec![],
                denied_read_roots: vec![],
                denied_write_roots: vec![],
                termination_proof_path: Some(proof.to_string_lossy().into_owned()),
                termination_proof_token: Some("owned-timeout-proof".into()),
                termination_request_path: None,
                shell_control_pipe: None,
            };
            let startup = STARTUPINFOW {
                cb: size_of::<STARTUPINFOW>() as u32,
                ..Default::default()
            };
            let mut command = wide(&command_line(&spec));
            let cwd = wide(&spec.cwd);
            let mut info = PROCESS_INFORMATION::default();
            unsafe {
                CreateProcessW(
                    PCWSTR::null(),
                    Some(PWSTR(command.as_mut_ptr())),
                    None,
                    None,
                    false,
                    CREATE_SUSPENDED,
                    None,
                    PCWSTR(cwd.as_ptr()),
                    &startup,
                    &mut info,
                )
            }
            .unwrap();
            let process = Handle(info.hProcess);
            let thread = Handle(info.hThread);
            let mut terminate = TerminateOnDrop {
                process: process.0,
                armed: true,
            };
            let started = Instant::now();
            let result = run_suspended_process_in_job(
                &spec,
                &process,
                &thread,
                &mut terminate,
                None,
                100,
                None,
            );
            let proof_value = fs::read_to_string(&proof).ok();
            assert!(format!("{:#}", result.unwrap_err()).contains("R verification timed out"));
            assert!(started.elapsed() < Duration::from_secs(5));
            let proof_value: serde_json::Value = serde_json::from_str(
                proof_value
                    .as_deref()
                    .expect("timeout proof should be written"),
            )
            .unwrap();
            assert_eq!(proof_value["version"], 1);
            assert_eq!(proof_value["token"], "owned-timeout-proof");
            assert_eq!(proof_value["processState"], "started-and-reaped");
            drop(terminate);
            drop(thread);
            drop(process);
            // CI can briefly retain a sharing lock after termination. Keep this cleanup grace
            // separate from the process-termination assertions and bounded to this test root.
            let cleanup_deadline = Instant::now() + Duration::from_secs(1);
            loop {
                match fs::remove_dir_all(&root) {
                    Ok(()) => break,
                    Err(error)
                        if error.raw_os_error() == Some(32)
                            && Instant::now() < cleanup_deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("remove timeout test directory: {error}"),
                }
            }
        }

        #[test]
        fn zero_exit_without_completed_r_probe_is_rejected() {
            use std::os::windows::process::CommandExt;
            let result = run_completed_r_probe(|writer| {
                let status = Command::new("cmd.exe")
                    .args(["/d", "/c", "exit 0"])
                    .stdout(writer)
                    .creation_flags(0x08000000)
                    .status()?;
                Ok(status.code().unwrap() as u32)
            });
            assert!(
                result.is_err(),
                "exit 0 without the completion marker must not authorize R"
            );
        }

        #[test]
        fn completed_r_probe_requires_success_and_drains_output() {
            use std::os::windows::process::CommandExt;
            for (script, expected) in [
                (
                    "[Console]::Write(('x' * 1100000)); [Console]::Write('OPEN_SCIENCE_R_ACCESS_OK'); exit 0",
                    0,
                ),
                ("[Console]::Write('OPEN_SCIENCE_R_ACCESS_OK'); exit 7", 7),
            ] {
                let result = run_completed_r_probe(|writer| {
                    let status = Command::new("powershell.exe")
                        .args([
                            "-NoLogo",
                            "-NoProfile",
                            "-NonInteractive",
                            "-Command",
                            script,
                        ])
                        .stdout(writer)
                        .creation_flags(0x08000000)
                        .status()?;
                    Ok(status.code().unwrap() as u32)
                });
                assert_eq!(result.unwrap(), expected);
            }
        }

        #[test]
        fn foreign_verification_client_is_rejected_before_permission_changes() {
            use std::os::windows::process::CommandExt;
            let installation_id = "987698769876987698769876";
            let parent = unique_test_root("foreign-verifier");
            let root = parent.join(installation_id);
            prepare_setup(installation_id, &root.to_string_lossy()).unwrap();
            let journal_before = fs::read(journal_path(&root)).unwrap();
            let mut previous = read_record(&journal_path(&root)).unwrap().unwrap();
            previous.state = OwnershipState::Owned;
            write_new_record(&receipt_path(&root), &previous).unwrap();
            let receipt_before = fs::read(receipt_path(&root)).unwrap();
            let acl_before = capture_acl_snapshot(&parent.to_string_lossy()).unwrap();
            let ticket =
                format!("{}{}", new_lease_id().unwrap(), new_lease_id().unwrap()).replace('-', "");
            // Wait for the script, not just process creation, before starting the server timeout.
            let client_ready = parent.join("client-ready");
            let script = format!(
                r#"[System.IO.File]::WriteAllText($env:OPEN_SCIENCE_TEST_READY, 'ready')
$deadline = [DateTime]::UtcNow.AddSeconds(30); while ([DateTime]::UtcNow -lt $deadline) {{
  $p = [System.IO.Pipes.NamedPipeClientStream]::new('.', 'LOCAL\OpenScience.RAccess.{ticket}', [System.IO.Pipes.PipeDirection]::InOut)
  try {{
    try {{ $p.Connect(1000) }} catch {{ Start-Sleep -Milliseconds 100; continue }}
    try {{ $null = $p.ReadByte() }} catch [System.IO.IOException] {{}}
    exit 0
  }} finally {{ $p.Dispose() }}
}}
Write-Error 'Foreign verification client did not connect before its deadline'
exit 1"#
            );
            let mut foreign = Command::new("powershell.exe")
                .args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &script,
                ])
                .env("OPEN_SCIENCE_TEST_READY", &client_ready)
                .creation_flags(0x08000000)
                .spawn()
                .unwrap();
            let startup = Instant::now();
            while !client_ready.exists() {
                if let Some(status) = foreign.try_wait().unwrap() {
                    panic!("Foreign verification client exited before readiness: {status}");
                }
                if startup.elapsed() > Duration::from_secs(30) {
                    let _ = foreign.kill();
                    let status = foreign.wait().unwrap();
                    panic!("Foreign verification client startup timed out: {status}");
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let server_ticket = ticket.clone();
            let server_root = root.clone();
            let expected_pid = unsafe { GetCurrentProcessId() };
            let server = std::thread::spawn(move || {
                authorize_runtime_access(
                    installation_id,
                    &server_root.to_string_lossy(),
                    &server_ticket,
                    expected_pid,
                    expected_pid,
                )
            });
            let error = format!("{:#}", server.join().unwrap().unwrap_err());
            let foreign = foreign.wait().unwrap();
            assert!(
                error.contains("Unexpected R verification client"),
                "server: {error}; foreign client: {foreign}"
            );
            assert!(
                foreign.success(),
                "foreign client: {foreign}; server: {error}"
            );
            assert_eq!(fs::read(journal_path(&root)).unwrap(), journal_before);
            assert_eq!(fs::read(receipt_path(&root)).unwrap(), receipt_before);
            assert_eq!(
                capture_acl_snapshot(&parent.to_string_lossy()).unwrap(),
                acl_before
            );
            fs::remove_dir_all(&parent).unwrap();
        }

        #[test]
        fn verification_pipe_has_one_server_and_bounds_control_messages() {
            let ticket =
                format!("{}{}", new_lease_id().unwrap(), new_lease_id().unwrap()).replace('-', "");
            let verifier = Handle(
                unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        GetCurrentProcessId(),
                    )
                }
                .unwrap(),
            );
            let mut server = create_verification_pipe(&ticket, verifier.0).unwrap();
            assert!(create_verification_pipe(&ticket, verifier.0).is_err());
            let name = wide(&verification_pipe_name(&ticket).unwrap());
            let client = unsafe {
                CreateFileW(
                    PCWSTR(name.as_ptr()),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_MODE(0),
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            }
            .unwrap();
            let mut client = unsafe { fs::File::from_raw_handle(client.0) };
            let mut client_pid = 0;
            unsafe { GetNamedPipeClientProcessId(pipe_handle(&server), &mut client_pid) }.unwrap();
            assert_eq!(client_pid, unsafe { GetCurrentProcessId() });
            client.write_all(b"rollback\n").unwrap();
            assert_eq!(
                read_verification_message(&mut server, || true).unwrap(),
                "rollback"
            );
            client.write_all(b"arbitrary-elevated-command\n").unwrap();
            assert!(
                format!(
                    "{:#}",
                    read_verification_message(&mut server, || true).unwrap_err()
                )
                .contains("Oversized")
            );
            assert!(verification_pipe_name("../../other").is_err());
        }

        #[test]
        fn acl_snapshot_restore_preserves_inheritance_control() {
            let root = unique_test_root("acl-restore");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();

            run_icacls(
                &path,
                &["/grant:r", "*S-1-1-0:(OI)(CI)RX", "/Q"],
                "modify test ACL on",
            )
            .unwrap();
            restore_acl_snapshot(&original).unwrap();
            let restored = capture_acl_snapshot(&path).unwrap();
            fs::remove_dir_all(&root).unwrap();

            assert_eq!(restored, original);
        }

        #[test]
        fn acl_restore_revokes_inherited_grants_blocked_by_traversal_protection() {
            let root = unique_test_root("restore-nested-traversal");
            let cache = root.join("cache");
            let notebook = cache.join("notebook");
            fs::create_dir_all(&notebook).unwrap();
            let paths = [&root, &cache, &notebook].map(|path| path.to_string_lossy().into_owned());
            let snapshots = paths
                .each_ref()
                .map(|path| capture_acl_snapshot(path).unwrap());
            let capability =
                CommandCapability::new(format!("open-science.test.{}", new_resource_key().unwrap()))
                    .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            apply_acl_grant(&paths[0], &identity, AclGrant::ReadOnlyTree).unwrap();
            apply_acl_grant(&paths[1], &identity, AclGrant::ReadOnlyDirectory).unwrap();
            apply_acl_grant(&paths[2], &identity, AclGrant::ModifyTree).unwrap();
            // Restore parent first, just as rebuild_acl_state does. The traversal grant
            // temporarily protects the child, blocking the parent's revocation propagation.
            for snapshot in &snapshots {
                restore_acl_snapshot(snapshot).unwrap();
            }
            // A protected capture includes inherited ACEs, unlike the explicit-only baseline.
            let mut remaining = Vec::new();
            for path in &paths {
                update_command_acl_native(path, &identity, None, true).unwrap();
                remaining.push(
                    capture_acl_snapshot(path)
                        .unwrap()
                        .dacl_sddl
                        .contains(&identity),
                );
            }
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(remaining, vec![false, false, false]);
        }

        #[test]
        fn acl_restore_preserves_inherited_aces_on_a_protected_directory() {
            let root = unique_test_root("protected-inherited-restore");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let capability =
                CommandCapability::new(format!("open-science.test.{}", new_resource_key().unwrap()))
                    .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            update_command_acl_native(&path, &identity, None, true).unwrap();
            let original = capture_acl_snapshot(&path).unwrap();
            assert!(original.dacl_protected);
            assert!(
                original.dacl_sddl.contains("ID;"),
                "fixture must retain inherited ACEs"
            );
            fs::write(
                root.join("original-acl.json"),
                serde_json::to_vec_pretty(&original).unwrap(),
            )
            .unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyDirectory).unwrap();
            let started = std::time::Instant::now();
            restore_acl_snapshot(&original).unwrap();
            eprintln!(
                "[acl-probe] protected restore {:?}; evidence {}",
                started.elapsed(),
                path
            );
            let restored = capture_acl_snapshot(&path).unwrap();
            fs::write(
                root.join("restored-acl.json"),
                serde_json::to_vec_pretty(&restored).unwrap(),
            )
            .unwrap();
            assert_eq!(restored, original, "retain failed ACL evidence in {}", path);
            fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn acl_restore_revokes_inheritable_grants_from_descendants() {
            fn full_dacl(path: &str) -> String {
                let name = wide(path);
                let mut descriptor = PSECURITY_DESCRIPTOR::default();
                let mut dacl = std::ptr::null_mut();
                unsafe {
                    GetNamedSecurityInfoW(
                        PCWSTR(name.as_ptr()),
                        SE_FILE_OBJECT,
                        DACL_SECURITY_INFORMATION,
                        None,
                        None,
                        Some(&mut dacl),
                        None,
                        &mut descriptor,
                    )
                }
                .ok()
                .unwrap();
                let _descriptor = LocalAllocation(descriptor.0);
                serialize_dacl(dacl).unwrap()
            }
            for protected in [false, true] {
                let root = unique_test_root("restore-inheritable-grant");
                let child = root.join("child");
                fs::create_dir_all(&child).unwrap();
                let path = root.to_string_lossy().into_owned();
                let child_path = child.to_string_lossy().into_owned();
                let capability =
                    CommandCapability::new(format!("open-science.test.{}", new_resource_key().unwrap()))
                        .unwrap();
                let identity = sid_text(capability.sid()).unwrap();
                if protected {
                    update_command_acl_native(&path, &identity, None, true).unwrap();
                }
                let original = capture_acl_snapshot(&path).unwrap();
                let child_original = full_dacl(&child_path);
                fs::write(
                    root.join("original-acl.json"),
                    serde_json::to_vec_pretty(&original).unwrap(),
                )
                .unwrap();
                apply_acl_grant(&path, &identity, AclGrant::ReadOnlyTree).unwrap();
                assert!(full_dacl(&child_path).contains(&identity));
                restore_acl_snapshot(&original).unwrap();
                assert_eq!(capture_acl_snapshot(&path).unwrap(), original);
                let child_restored = full_dacl(&child_path);
                assert!(
                    !child_restored.contains(&identity),
                    "child must lose the revoked capability"
                );
                assert_eq!(child_restored, child_original);
                fs::remove_dir_all(&root).unwrap();
            }
        }

        #[test]
        fn acl_restore_of_traversal_does_not_rewrite_unrelated_descendants() {
            let root = unique_test_root("restore-traversal-descendants");
            let child = root.join("unrelated-child");
            fs::create_dir_all(&child).unwrap();
            let path = root.to_string_lossy().into_owned();
            let child_path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let mut child_legacy = capture_acl_snapshot(&child_path).unwrap();
            child_legacy.dacl_auto_inherited = false;
            child_legacy.dacl_auto_inherit_requested = false;
            restore_acl_snapshot(&child_legacy).unwrap();
            let child_original = capture_acl_snapshot(&child_path).unwrap();
            let capability =
                CommandCapability::new(format!("open-science.test.{}", new_resource_key().unwrap()))
                    .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            fs::write(
                root.join("original-acl.json"),
                serde_json::to_vec_pretty(&original).unwrap(),
            )
            .unwrap();
            fs::write(
                root.join("child-original-acl.json"),
                serde_json::to_vec_pretty(&child_original).unwrap(),
            )
            .unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyDirectory).unwrap();
            assert_eq!(capture_acl_snapshot(&child_path).unwrap(), child_original);
            let started = std::time::Instant::now();
            restore_acl_snapshot(&original).unwrap();
            eprintln!(
                "[acl-probe] traversal restore {:?}; evidence {}",
                started.elapsed(),
                path
            );
            let child_restored = capture_acl_snapshot(&child_path).unwrap();
            fs::write(
                root.join("child-restored-acl.json"),
                serde_json::to_vec_pretty(&child_restored).unwrap(),
            )
            .unwrap();
            assert_eq!(capture_acl_snapshot(&path).unwrap(), original);
            assert_eq!(
                child_restored, child_original,
                "retain failed ACL evidence in {}",
                path
            );
            fs::remove_dir_all(&root).unwrap();
        }

        #[test]
        fn native_command_acl_handles_unicode_targets_and_missing_release_targets() {
            let root = unique_test_root("命令-权限-lease");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyTree).unwrap();
            assert_ne!(capture_acl_snapshot(&path).unwrap(), original);
            fs::remove_dir_all(&root).unwrap();
            restore_acl_snapshot(&original).unwrap();
        }

        #[test]
        fn native_read_only_grant_retains_icacls_read_and_execute_permissions() {
            fn capability_grants(path: &str, identity: &str) -> Vec<String> {
                let name = wide(path);
                let mut descriptor = PSECURITY_DESCRIPTOR::default();
                let mut dacl = std::ptr::null_mut();
                unsafe {
                    GetNamedSecurityInfoW(
                        PCWSTR(name.as_ptr()),
                        SE_FILE_OBJECT,
                        DACL_SECURITY_INFORMATION,
                        None,
                        None,
                        Some(&mut dacl),
                        None,
                        &mut descriptor,
                    )
                }
                .ok()
                .unwrap();
                let _descriptor = LocalAllocation(descriptor.0);
                // Compare this capability's effective ACEs, including child inheritance. icacls
                // can materialize unrelated system ACEs on hosted runners; those are not part
                // of the command grant and must not define its expected access mask.
                serialize_dacl(dacl)
                    .unwrap()
                    .split('(')
                    .skip(1)
                    .filter(|ace| ace.ends_with(&format!(";;;{identity})")))
                    .map(str::to_owned)
                    .collect()
            }
            let root = unique_test_root("runtime-读取-执行");
            fs::create_dir_all(&root).unwrap();
            let child = root.join("runtime.dll");
            fs::write(&child, b"runtime fixture").unwrap();
            let path = root.to_string_lossy().into_owned();
            let child_path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            let access = format!("*{identity}:(OI)(CI)RX");
            run_icacls(
                &path,
                &["/grant:r", &access, "/Q"],
                "grant runtime execution",
            )
            .unwrap();
            let expected_root = capability_grants(&path, &identity);
            let expected_child = capability_grants(&child_path, &identity);
            restore_acl_snapshot(&original).unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyTree).unwrap();
            let actual_root = capability_grants(&path, &identity);
            let actual_child = capability_grants(&child_path, &identity);
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(expected_root.len(), 1);
            assert_eq!(expected_child.len(), 1);
            assert_eq!(actual_root, expected_root);
            assert_eq!(actual_child, expected_child);
        }

        #[test]
        fn command_traversal_does_not_rewrite_descendant_acls() {
            let root = unique_test_root("command-traversal-descendants");
            let child = root.join("unrelated-child");
            fs::create_dir_all(&child).unwrap();
            let path = root.to_string_lossy();
            let child_path = child.to_string_lossy();
            let original = capture_acl_snapshot(&path).unwrap();
            let mut legacy = capture_acl_snapshot(&child_path).unwrap();
            legacy.dacl_auto_inherited = false;
            legacy.dacl_auto_inherit_requested = false;
            restore_acl_snapshot(&legacy).unwrap();
            let child_original = capture_acl_snapshot(&child_path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}", new_resource_key().unwrap()
            )).unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyDirectory).unwrap();
            let after_grant = capture_acl_snapshot(&child_path).unwrap();
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(after_grant, child_original);
        }

        #[test]
        fn protected_boundary_sets_dacl_protected_without_traversal_ace() {
            let root = unique_test_root("protected-boundary-clean-acl");
            let child = root.join("denied");
            fs::create_dir_all(&child).unwrap();
            let path = root.to_string_lossy().into_owned();
            let child_path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();

            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyTree).unwrap();
            update_command_acl_native(&child_path, &identity, None, true).unwrap();
            let protected = capture_acl_snapshot(&child_path).unwrap();
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(&root).unwrap();

            assert!(protected.dacl_protected);
        }

        #[test]
        fn acl_preflight_inspection_is_read_only() {
            let root = unique_test_root("acl-preflight-read-only");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let before = capture_acl_snapshot(&path).unwrap();

            validate_supported_path(&path, "rw").unwrap();
            validate_acl_plan_path(&path, "rw", "target", true, None, &BTreeSet::new()).unwrap();

            assert_eq!(capture_acl_snapshot(&path).unwrap(), before);
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn required_planner_preserves_optional_read_tree_over_required_traversal() {
            let root = unique_test_root("optional-parent-planner");
            let required = root.join("required");
            fs::create_dir_all(&required).unwrap();
            let request: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": required.to_string_lossy(), "access": "rw"
            }))
            .unwrap();
            let mut spec = preflight_launch_spec(&request).unwrap();
            let parent = root.to_string_lossy().into_owned();
            spec.optional_read_only_roots.push(parent.clone());
            // Admission folds optional read roots into the required planner input.
            spec.read_only_roots
                .extend(spec.optional_read_only_roots.iter().cloned());
            let grants = required_command_acl_grants(&spec).unwrap();
            assert_eq!(grants.get(&parent), Some(&AclGrant::ReadOnlyTree));
            assert_eq!(
                grants.get(&required.to_string_lossy().into_owned()),
                Some(&AclGrant::ModifyTree)
            );
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn optional_write_inside_denied_write_ancestor_is_not_admitted() {
            let root = unique_test_root("optional-denied-write");
            let protected = root.join("protected");
            let optional = protected.join("optional");
            let required = root.join("required");
            fs::create_dir_all(&optional).unwrap();
            fs::create_dir_all(&required).unwrap();

            let spec = LaunchSpec {
                executable: "cmd.exe".into(),
                arguments: Vec::new(),
                verbatim_arguments: false,
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                read_only_roots: Vec::new(),
                optional_read_only_roots: Vec::new(),
                read_write_roots: vec![required.to_string_lossy().into_owned()],
                optional_read_write_roots: vec![optional.to_string_lossy().into_owned()],
                denied_read_roots: Vec::new(),
                denied_write_roots: vec![protected.to_string_lossy().into_owned()],
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            };

            let admitted = admit_optional_roots(&spec);
            assert!(admitted.optional_read_write_roots.is_empty());

            // The legal required root still plans; the unrelated optional write root must not
            // block it or re-grant writes inside the denied-write subtree.
            let grants = required_command_acl_grants(&spec).unwrap();
            assert!(grants.contains_key(&required.to_string_lossy().into_owned()));

            // The same path requested as a required writable root remains a hard policy error.
            let mut required_spec = spec.clone();
            required_spec.optional_read_write_roots.clear();
            required_spec.read_write_roots = vec![optional.to_string_lossy().into_owned()];
            assert!(required_command_acl_grants(&required_spec).is_err());

            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn preflight_uses_execution_protected_boundaries() {
            let root = unique_test_root("preflight-policy-boundaries");
            let protected = root.join("protected");
            fs::create_dir_all(&protected).unwrap();
            let request: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": root.to_string_lossy(), "access": "rw",
                "filesystem": {
                    "readOnlyRoots": [root.to_string_lossy()],
                    "readWriteRoots": [root.to_string_lossy()],
                    "deniedReadRoots": [protected.to_string_lossy()],
                    "deniedWriteRoots": []
                }
            }))
            .unwrap();
            let mut spec = preflight_launch_spec(&request).unwrap();
            let error = required_command_acl_grants(&spec).unwrap_err();
            let failure = error.downcast_ref::<AclFailure>().unwrap();
            assert_eq!(failure.code, "WINDOWS_ACL_POLICY_CONFLICT");
            assert_eq!(failure.path, protected.to_string_lossy());
            assert_eq!(failure.stage, "policy-plan");
            spec.denied_read_roots.clear();
            spec.denied_write_roots
                .push(protected.to_string_lossy().into_owned());
            let grants = required_command_acl_grants(&spec).unwrap();
            assert_eq!(
                grants.get(&protected.to_string_lossy().into_owned()),
                Some(&AclGrant::ReadOnlyTree)
            );
            let planned = grants
                .keys()
                .map(|path| normalize_acl_path(Path::new(path)))
                .collect();
            validate_acl_plan_path(
                &root.to_string_lossy(),
                "rw",
                "target",
                true,
                None,
                &planned,
            )
            .unwrap();
            fs::remove_dir_all(root).unwrap();
        }

        fn policy_spec(
            read_only_roots: Vec<String>,
            read_write_roots: Vec<String>,
            denied_read_roots: Vec<String>,
            denied_write_roots: Vec<String>,
        ) -> LaunchSpec {
            LaunchSpec {
                executable: "cmd.exe".into(),
                arguments: Vec::new(),
                verbatim_arguments: false,
                cwd: std::env::temp_dir().to_string_lossy().into_owned(),
                read_only_roots,
                optional_read_only_roots: Vec::new(),
                optional_read_write_roots: Vec::new(),
                read_write_roots,
                denied_read_roots,
                denied_write_roots,
                termination_proof_path: None,
                termination_proof_token: None,
                termination_request_path: None,
                shell_control_pipe: None,
            }
        }

        #[test]
        fn preflight_launch_spec_rejects_relative_paths_per_field() {
            for invalid in ["", "folder", "C:folder", r"\folder"] {
                let cases = [
                    ("path", serde_json::json!({"path": invalid, "access": "rw"})),
                    (
                        "requestedPath",
                        serde_json::json!({
                            "path": r"C:\data", "access": "rw", "requestedPath": invalid
                        }),
                    ),
                    (
                        "readOnlyRoots",
                        serde_json::json!({
                            "path": r"C:\data", "access": "rw",
                            "filesystem": {
                                "readOnlyRoots": [invalid],
                                "readWriteRoots": [r"C:\data"],
                                "deniedReadRoots": [r"C:\protected"],
                                "deniedWriteRoots": [r"C:\protected"]
                            }
                        }),
                    ),
                    (
                        "readWriteRoots",
                        serde_json::json!({
                            "path": r"C:\data", "access": "rw",
                            "filesystem": {
                                "readOnlyRoots": [r"C:\readonly"],
                                "readWriteRoots": [invalid],
                                "deniedReadRoots": [r"C:\protected"],
                                "deniedWriteRoots": [r"C:\protected"]
                            }
                        }),
                    ),
                    (
                        "deniedReadRoots",
                        serde_json::json!({
                            "path": r"C:\data", "access": "rw",
                            "filesystem": {
                                "readOnlyRoots": [r"C:\readonly"],
                                "readWriteRoots": [r"C:\data"],
                                "deniedReadRoots": [invalid],
                                "deniedWriteRoots": [r"C:\protected"]
                            }
                        }),
                    ),
                    (
                        "deniedWriteRoots",
                        serde_json::json!({
                            "path": r"C:\data", "access": "rw",
                            "filesystem": {
                                "readOnlyRoots": [r"C:\readonly"],
                                "readWriteRoots": [r"C:\data"],
                                "deniedReadRoots": [r"C:\protected-read"],
                                "deniedWriteRoots": [invalid]
                            }
                        }),
                    ),
                ];
                for (label, value) in cases {
                    let request: AclPreflightSpec = serde_json::from_value(value).unwrap();
                    let error = format!("{:#}", preflight_launch_spec(&request).unwrap_err());
                    assert!(error.contains(label), "{invalid:?} {label}: {error}");
                    assert!(
                        error.contains("must be absolute"),
                        "{invalid:?} {label}: {error}"
                    );
                }
            }
        }

        #[test]
        fn preflight_launch_spec_accepts_absolute_paths_and_absent_optional_fields() {
            for path in [
                r"C:\data",
                r"C:/data",
                r"\\?\C:\data",
                // Absolute-path acceptance does not mean the network share is supported; the
                // rejection test below covers the policy check separately.
                r"\\server\share\data",
                r"\\?\UNC\server\share\data",
            ] {
                let request: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                    "path": path, "access": "rw"
                }))
                .unwrap();
                let spec = preflight_launch_spec(&request).unwrap();
                assert_eq!(spec.read_write_roots, vec![path]);
            }

            let missing: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": r"C:\data", "access": "ro"
            }))
            .unwrap();
            let spec = preflight_launch_spec(&missing).unwrap();
            assert_eq!(spec.read_only_roots, vec![r"C:\data"]);
            assert!(spec.read_write_roots.is_empty());

            let empty: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": r"C:\data", "access": "rw",
                "filesystem": {
                    "readOnlyRoots": [],
                    "readWriteRoots": [],
                    "deniedReadRoots": [],
                    "deniedWriteRoots": []
                }
            }))
            .unwrap();
            let spec = preflight_launch_spec(&empty).unwrap();
            assert!(spec.read_only_roots.is_empty());
            assert!(spec.read_write_roots.is_empty());
            assert!(spec.denied_read_roots.is_empty());
            assert!(spec.denied_write_roots.is_empty());

            let populated: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": r"C:\data", "access": "rw", "requestedPath": r"C:/data",
                "filesystem": {
                    "readOnlyRoots": [r"C:\readonly"],
                    "readWriteRoots": [r"C:\writable"],
                    "deniedReadRoots": [r"C:\denied-read"],
                    "deniedWriteRoots": [r"C:\denied-write"]
                }
            }))
            .unwrap();
            let spec = preflight_launch_spec(&populated).unwrap();
            assert_eq!(spec.read_only_roots, vec![r"C:\readonly"]);
            assert_eq!(spec.read_write_roots, vec![r"C:\writable"]);
            assert_eq!(spec.denied_read_roots, vec![r"C:\denied-read"]);
            assert_eq!(spec.denied_write_roots, vec![r"C:\denied-write"]);
        }

        #[test]
        fn network_share_rejection_reports_unsupported_without_accessing_a_share() {
            for path in [r"\\server\share\data", r"\\?\UNC\server\share\data"] {
                let error = reject_network_or_hosted_volume(path, "rw", "target").unwrap_err();
                let failure = error.downcast_ref::<AclFailure>().unwrap();
                assert_eq!(failure.code, "WINDOWS_ACL_NETWORK_PATH_UNSUPPORTED");
                assert_eq!(failure.path, path);
            }
        }

        #[test]
        fn writable_root_allows_a_protected_read_only_subtree() {
            let root = unique_test_root("denied-write-subtree");
            let protected = root.join(".git");
            fs::create_dir_all(&protected).unwrap();
            let spec = policy_spec(
                Vec::new(),
                vec![root.to_string_lossy().into_owned()],
                Vec::new(),
                vec![protected.to_string_lossy().into_owned()],
            );

            let grants = required_command_acl_grants(&spec).unwrap();

            assert_eq!(
                grants.get(&root.to_string_lossy().into_owned()),
                Some(&AclGrant::ModifyTree)
            );
            assert_eq!(
                grants.get(&protected.to_string_lossy().into_owned()),
                Some(&AclGrant::ReadOnlyTree)
            );
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn equal_denied_write_root_downgrades_to_read_only() {
            let root = unique_test_root("denied-write-equal");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let spec = policy_spec(
                Vec::new(),
                vec![path.clone()],
                Vec::new(),
                vec![path.clone()],
            );

            let grants = required_command_acl_grants(&spec).unwrap();

            assert_eq!(grants.get(&path), Some(&AclGrant::ReadOnlyTree));
            assert_ne!(grants.get(&path), Some(&AclGrant::ModifyTree));
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn denied_write_ancestor_of_writable_root_is_a_policy_conflict() {
            let root = unique_test_root("denied-write-ancestor");
            let protected = root.join("protected");
            let writable = protected.join("output");
            fs::create_dir_all(&writable).unwrap();
            let spec = policy_spec(
                Vec::new(),
                vec![writable.to_string_lossy().into_owned()],
                Vec::new(),
                vec![protected.to_string_lossy().into_owned()],
            );

            let error = required_command_acl_grants(&spec).unwrap_err();
            let failure = error.downcast_ref::<AclFailure>().unwrap();

            assert_eq!(failure.code, "WINDOWS_ACL_POLICY_CONFLICT");
            assert_eq!(failure.path, protected.to_string_lossy());
            assert_eq!(failure.access, "rw");
            assert_eq!(failure.stage, "policy-plan");
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn denied_write_root_overlapping_a_read_only_root_is_redundant() {
            let root = unique_test_root("denied-write-read-only-overlap");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let spec = policy_spec(
                vec![path.clone()],
                Vec::new(),
                Vec::new(),
                vec![path.clone()],
            );

            let grants = required_command_acl_grants(&spec).unwrap();

            assert_eq!(grants.get(&path), Some(&AclGrant::ReadOnlyTree));
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn writable_roots_inside_a_protected_tree_conflict_in_any_order() {
            let root = unique_test_root("denied-write-ordering");
            let outside = root.join("outside");
            let protected = root.join("protected");
            let inside = protected.join("output");
            fs::create_dir_all(&outside).unwrap();
            fs::create_dir_all(&inside).unwrap();
            let denied = vec![protected.to_string_lossy().into_owned()];
            let outside = outside.to_string_lossy().into_owned();
            let protected = protected.to_string_lossy().into_owned();
            let inside = inside.to_string_lossy().into_owned();
            let root = root.to_string_lossy().into_owned();

            for roots in [
                vec![outside.clone(), root.clone(), inside.clone()],
                vec![inside.clone(), root.clone(), outside.clone()],
            ] {
                let spec = policy_spec(Vec::new(), roots, Vec::new(), denied.clone());
                let error = required_command_acl_grants(&spec).unwrap_err();
                assert_eq!(
                    error.downcast_ref::<AclFailure>().unwrap().code,
                    "WINDOWS_ACL_POLICY_CONFLICT"
                );
            }

            let spec = policy_spec(
                Vec::new(),
                vec![root.clone(), outside.clone()],
                Vec::new(),
                denied,
            );
            let grants = required_command_acl_grants(&spec).unwrap();
            assert_eq!(grants.get(&root), Some(&AclGrant::ModifyTree));
            assert_eq!(grants.get(&protected), Some(&AclGrant::ReadOnlyTree));
            assert_eq!(grants.get(&outside), Some(&AclGrant::ModifyTree));
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn preflight_reports_a_contended_operation_lock_as_busy() {
            // Named mutexes are keyed by installation ID; a fixed test ID would make parallel
            // tests contend with each other.
            let installation_id = &new_resource_key().unwrap()[..24];
            let root = unique_test_root("preflight-operation-lock");
            let requested_root = root.join(installation_id);
            fs::create_dir_all(&requested_root).unwrap();
            let requested_root = requested_root.to_string_lossy().into_owned();
            let request: AclPreflightSpec = serde_json::from_value(serde_json::json!({
                "path": root.to_string_lossy(), "access": "ro"
            }))
            .unwrap();

            let lock = OperationLock::acquire(installation_id).unwrap();
            let response = std::thread::scope(|scope| {
                scope
                    .spawn(move || {
                        preflight_filesystem_acls(installation_id, &requested_root, &request)
                    })
                    .join()
            });
            drop(lock);
            fs::remove_dir_all(root).unwrap();

            let response = response.unwrap();
            assert!(!response.ok);
            let failure = response.error.unwrap();
            assert_eq!(failure.code, "WINDOWS_ACL_PREFLIGHT_BUSY");
        }

        #[test]
        fn preflight_reports_owned_traversal_as_retryable_without_changing_acl() {
            let root = unique_test_root("preflight-active-traversal");
            let child = root.join("child");
            fs::create_dir_all(&child).unwrap();
            let path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            assert!(!original.dacl_protected);
            let installation_id = "0123456789abcdef01234567";
            let lease_id = new_lease_id().unwrap();
            let capability =
                CommandCapability::new(command_capability_name(installation_id, &lease_id))
                    .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyDirectory).unwrap();
            let before = capture_acl_snapshot(&path).unwrap();
            assert!(before.dacl_protected);
            let state = AclState {
                schema_version: ACL_STATE_SCHEMA,
                installation_id: installation_id.into(),
                snapshots: vec![original.clone()],
                restricted_writes: BTreeSet::new(),
                leases: vec![AclLeaseRecord {
                    schema_version: ACL_LEASE_SCHEMA,
                    installation_id: installation_id.into(),
                    lease_id,
                    owner_process_id: unsafe { GetCurrentProcessId() },
                    capability_name: capability.name().into(),
                    capability_sid: identity,
                    grants: vec![AclLeaseGrant {
                        path: path.clone(),
                        access: AclGrant::ReadOnlyDirectory,
                        protected_boundary: false,
                    }],
                }],
            };
            let error = validate_affected_descendants(&root, "rw", Some(&state), &BTreeSet::new())
                .unwrap_err();
            assert_eq!(
                error.downcast_ref::<AclFailure>().unwrap().code,
                "WINDOWS_ACL_PREFLIGHT_ACTIVE_LEASE"
            );
            assert_eq!(capture_acl_snapshot(&path).unwrap(), before);
            restore_acl_snapshot(&original).unwrap();
            validate_affected_descendants(&root, "rw", None, &BTreeSet::new()).unwrap();
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn acl_preflight_skips_system_parent_traversal() {
            let program_files = known_folder_path(&FOLDERID_ProgramFiles).unwrap();
            let path = program_files.to_string_lossy();
            assert!(!preflight_requires_traversal_grant(
                &path,
                AclGrant::ReadOnlyDirectory
            ));
            assert!(preflight_requires_traversal_grant(
                &path,
                AclGrant::ReadOnlyTree
            ));
        }

        #[test]
        fn acl_preflight_rejects_a_directory_junction() {
            let root = unique_test_root("acl-preflight-junction");
            let target = root.join("target");
            let junction = root.join("junction");
            fs::create_dir_all(&target).unwrap();
            let output = Command::new("cmd.exe")
                .args(["/d", "/c", "mklink", "/J"])
                .arg(junction.as_os_str())
                .arg(target.as_os_str())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "could not create test junction: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            );

            let error = reject_reparse_points(&junction, "rw", "target").unwrap_err();
            assert_eq!(
                error.downcast_ref::<AclFailure>().unwrap().code,
                "WINDOWS_ACL_REPARSE_POINT_UNSUPPORTED"
            );
            fs::remove_dir(&junction).unwrap();
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn acl_preflight_rejects_a_protected_descendant() {
            let root = unique_test_root("acl-preflight-protected-descendant");
            let child = root.join("child");
            fs::create_dir_all(&child).unwrap();
            let child_path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&child_path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            update_command_acl_native(&child_path, &identity, None, true).unwrap();

            let error =
                validate_affected_descendants(&root, "rw", None, &BTreeSet::new()).unwrap_err();

            assert_eq!(
                error.downcast_ref::<AclFailure>().unwrap().code,
                "WINDOWS_ACL_DESCENDANT_DACL_PROTECTED"
            );
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn target_scope_skips_the_descendant_walk_that_tree_scope_rejects() {
            let root = unique_test_root("acl-preflight-target-scope");
            let child = root.join("child");
            fs::create_dir_all(&child).unwrap();
            let child_path = child.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&child_path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            update_command_acl_native(&child_path, &identity, None, true).unwrap();

            let root_path = root.to_string_lossy().into_owned();
            assert!(preflight_scope_requires_descendants(
                AclPreflightScope::Tree,
                AclGrant::ModifyTree
            ));
            assert!(!preflight_scope_requires_descendants(
                AclPreflightScope::Target,
                AclGrant::ModifyTree
            ));
            assert!(!preflight_scope_requires_descendants(
                AclPreflightScope::Tree,
                AclGrant::ReadOnlyDirectory
            ));

            // 'tree' reports the protected descendant; 'target' must pass with the same tree.
            let error = validate_acl_plan_path(
                &root_path,
                "rw",
                "target",
                preflight_scope_requires_descendants(AclPreflightScope::Tree, AclGrant::ModifyTree),
                None,
                &BTreeSet::new(),
            )
            .unwrap_err();
            assert_eq!(
                error.downcast_ref::<AclFailure>().unwrap().code,
                "WINDOWS_ACL_DESCENDANT_DACL_PROTECTED"
            );
            validate_acl_plan_path(
                &root_path,
                "rw",
                "target",
                preflight_scope_requires_descendants(
                    AclPreflightScope::Target,
                    AclGrant::ModifyTree,
                ),
                None,
                &BTreeSet::new(),
            )
            .unwrap();

            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(root).unwrap();
        }

        #[test]
        fn native_traversal_grant_excludes_directory_listing() {
            let root = unique_test_root("runtime-traversal");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            apply_acl_grant(&path, &identity, AclGrant::ReadOnlyDirectory).unwrap();

            let name = wide(&path);
            let mut descriptor = PSECURITY_DESCRIPTOR::default();
            let mut dacl = std::ptr::null_mut();
            unsafe {
                GetNamedSecurityInfoW(
                    PCWSTR(name.as_ptr()),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    None,
                    None,
                    Some(&mut dacl),
                    None,
                    &mut descriptor,
                )
            }
            .ok()
            .unwrap();
            let _descriptor = LocalAllocation(descriptor.0);
            let mut info = ACL_SIZE_INFORMATION::default();
            unsafe {
                GetAclInformation(
                    dacl,
                    (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                    size_of::<ACL_SIZE_INFORMATION>() as u32,
                    AclSizeInformation,
                )
            }
            .unwrap();
            let mut masks = Vec::new();
            let capability_sid = capability.sid();
            for index in 0..info.AceCount {
                let mut ace = std::ptr::null_mut();
                unsafe { GetAce(dacl, index, &mut ace) }.unwrap();
                let header = unsafe { &*ace.cast::<ACE_HEADER>() };
                if header.AceType == 0
                    && (header.AceSize as usize) >= size_of::<ACCESS_ALLOWED_ACE>()
                {
                    let entry = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
                    let entry_sid = PSID((&entry.SidStart as *const u32).cast_mut().cast());
                    if unsafe { EqualSid(capability_sid, entry_sid) }.is_ok()
                        && header.AceFlags == 0
                    {
                        masks.push(entry.Mask);
                    }
                }
            }
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(&root).unwrap();

            assert_eq!(masks, vec![DIRECTORY_TRAVERSAL_ACCESS]);
            assert_eq!(masks[0] & FILE_LIST_DIRECTORY.0, 0);
            assert_ne!(masks[0] & FILE_TRAVERSE.0, 0);
        }

        #[test]
        fn parent_traversal_skips_system_boundaries_and_unwritable_ancestors() {
            let profile_parent = known_folder_path(&FOLDERID_Profile)
                .and_then(|profile| profile.parent().map(Path::to_owned))
                .expect("Windows profile parent should resolve");
            let denied = vec![
                profile_parent
                    .join("owner")
                    .join("private")
                    .to_string_lossy()
                    .into_owned(),
            ];
            assert!(!parent_acl_grant_is_allowed(
                &profile_parent.to_string_lossy(),
                &denied,
                false,
                true
            ));
            assert!(parent_acl_grant_is_allowed(
                &profile_parent.join("owner").to_string_lossy(),
                &denied,
                false,
                true
            ));
            assert!(!parent_acl_grant_is_allowed(
                &profile_parent.join("owner").join("private").to_string_lossy(),
                &denied,
                false,
                true
            ));
            let program_files = known_folder_path(&FOLDERID_ProgramFiles)
                .expect("Windows Program Files should resolve");
            assert!(!parent_acl_grant_is_allowed(
                &program_files.to_string_lossy(),
                &[],
                false,
                true
            ));
        }

        #[test]
        fn runtime_snapshot_accepts_legacy_profile_directory_mask() {
            let root = unique_test_root("runtime-legacy-mask");
            fs::create_dir_all(&root).unwrap();
            let path = root.to_string_lossy().into_owned();
            let original = capture_acl_snapshot(&path).unwrap();
            let capability = CommandCapability::new(format!(
                "open-science.test.{}",
                new_resource_key().unwrap()
            ))
            .unwrap();
            let identity = sid_text(capability.sid()).unwrap();
            super::super::directory_access::update(&path, &identity, true, false).unwrap();
            let snapshot = capture_acl_snapshot(&path).unwrap();

            let result = runtime_snapshot_dacl(&snapshot, &identity, true);

            super::super::directory_access::update(&path, &identity, false, true).unwrap();
            restore_acl_snapshot(&original).unwrap();
            fs::remove_dir_all(&root).unwrap();
            assert!(result.is_ok(), "legacy runtime directory ACL must remain recognized");
        }

        #[test]
        fn native_acl_grant_error_keeps_action_context_and_stable_marker() {
            let path = unique_test_root("missing-grant-target");
            let error = apply_acl_grant(
                &path.to_string_lossy(),
                "S-1-15-3-1",
                AclGrant::ReadOnlyTree,
            )
            .unwrap_err();
            let message = format!("{error:#}");
            assert!(message.contains("grant AppContainer access to"));
            assert!(message.contains(WINDOWS_ACL_TARGET_MISSING_MARKER));
        }

        #[test]
        fn acl_snapshot_restore_skips_only_unchanged_acl() {
            let snapshot = AclSnapshot {
                path: r"C:\Program Files\GitHub CLI".to_owned(),
                dacl_sddl: "D:".to_owned(),
                dacl_protected: false,
                dacl_auto_inherited: true,
                dacl_auto_inherit_requested: false,
            };
            let mut restore_called = false;

            restore_acl_snapshot_if_needed(&snapshot, &snapshot, || {
                restore_called = true;
                Ok(())
            })
            .unwrap();

            assert!(!restore_called);

            let changed = AclSnapshot {
                dacl_sddl: "D:(A;;GA;;;WD)".to_owned(),
                ..snapshot.clone()
            };
            restore_acl_snapshot_if_needed(&snapshot, &changed, || {
                restore_called = true;
                Ok(())
            })
            .unwrap();

            assert!(restore_called);
        }
    }
}

#[cfg(windows)]
fn probe_filesystem(
    system_file: &str,
    read_only_file: &str,
    read_write_file: &str,
    denied_file: &str,
) -> Result<()> {
    std::fs::metadata(system_file).context("probe required Windows system file")?;
    let contents = std::fs::read_to_string(read_only_file).context("probe read-only file read")?;
    if contents.trim() != "readable" {
        bail!("probe read-only file had unexpected contents");
    }
    if std::fs::write(read_only_file, b"changed").is_ok() {
        bail!("probe wrote to a read-only file");
    }
    if std::fs::read(denied_file).is_ok() {
        bail!("probe read a denied file");
    }
    std::fs::write(read_write_file, b"allowed").context("probe read-write file write")?;
    Ok(())
}

#[cfg(windows)]
fn probe_protected_workspace(
    workspace: &str,
    writable_file: &str,
    protected_file: &str,
    protected_directory: &str,
) -> Result<()> {
    std::fs::write(writable_file, b"updated").context("probe existing workspace file write")?;

    let created_file = Path::new(workspace).join("created-by-sandbox.txt");
    std::fs::write(&created_file, b"created").context("probe workspace file create")?;
    let created_contents =
        std::fs::read_to_string(&created_file).context("probe created workspace file reopen")?;
    if created_contents != "created" {
        bail!("probe created workspace file had unexpected contents");
    }
    let created_directory = Path::new(workspace).join("created-directory");
    std::fs::create_dir(&created_directory).context("probe workspace directory create")?;
    let nested_file = created_directory.join("nested.txt");
    std::fs::write(&nested_file, b"nested").context("probe nested workspace file create")?;
    if std::fs::read_to_string(&nested_file).context("probe nested workspace file reopen")?
        != "nested"
    {
        bail!("probe nested workspace file had unexpected contents");
    }

    std::fs::read(protected_file).context("probe protected workspace file read")?;
    if std::fs::write(protected_file, b"changed").is_ok() {
        bail!("probe wrote to a protected workspace file");
    }
    if std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(protected_file)
        .is_ok()
    {
        bail!("probe truncated a protected workspace file");
    }
    if std::fs::remove_file(protected_file).is_ok() {
        bail!("probe deleted a protected workspace file");
    }

    let protected_entry = Path::new(protected_directory).join("existing-hook");
    std::fs::read(&protected_entry).context("probe protected workspace directory read")?;
    if std::fs::write(
        Path::new(protected_directory).join("created-hook"),
        b"created",
    )
    .is_ok()
    {
        bail!("probe created a file in a protected workspace directory");
    }
    if std::fs::remove_file(&protected_entry).is_ok() {
        bail!("probe deleted a file in a protected workspace directory");
    }
    Ok(())
}

#[cfg(windows)]
fn run() -> Result<i32> {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("probe-filesystem") => {
            let system_file = args.next().context("missing system file")?;
            let read_only_file = args.next().context("missing read-only file")?;
            let read_write_file = args.next().context("missing read-write file")?;
            let denied_file = args.next().context("missing denied file")?;
            if args.next().is_some() {
                bail!("unexpected filesystem probe argument");
            }
            probe_filesystem(
                &system_file,
                &read_only_file,
                &read_write_file,
                &denied_file,
            )?;
            Ok(0)
        }
        Some("probe-protected-workspace") => {
            let workspace = args.next().context("missing workspace")?;
            let writable_file = args.next().context("missing writable file")?;
            let protected_file = args.next().context("missing protected file")?;
            let protected_directory = args.next().context("missing protected directory")?;
            if args.next().is_some() {
                bail!("unexpected protected workspace probe argument");
            }
            probe_protected_workspace(
                &workspace,
                &writable_file,
                &protected_file,
                &protected_directory,
            )?;
            Ok(0)
        }
        Some("configured") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected configured argument");
            }
            println!("{}", windows_host::configured(&installation_id, &ownership_root)?);
            Ok(0)
        }
        Some("inspect-acl-leases") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected inspect-acl-leases argument");
            }
            windows_host::inspect_acl_leases(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("status") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected status argument");
            }
            windows_host::status(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("preflight-filesystem-acls") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let encoded = args.next().context("missing ACL preflight specification")?;
            if args.next().is_some() {
                bail!("unexpected ACL preflight argument");
            }
            println!(
                "{}",
                serde_json::to_string(&windows_host::preflight_filesystem_acls(
                    &installation_id,
                    &ownership_root,
                    &decode_acl_preflight_spec(&encoded)?,
                ))?
            );
            Ok(0)
        }
        Some("prepare-setup") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected prepare-setup argument");
            }
            windows_host::prepare_setup(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some(
            command @ ("prepare-runtime-access"
            | "prepare-verified-runtime-access"
            | "prepare-remove-runtime-access"
            | "runtime-access-status"),
        ) => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let executable = args.next().context("missing selected R interpreter")?;
            if args.next().is_some() {
                bail!("unexpected runtime-access argument");
            }
            if command == "runtime-access-status" {
                windows_host::runtime_access_status(
                    &installation_id,
                    &ownership_root,
                    &executable,
                )?;
            } else {
                windows_host::prepare_runtime_access(
                    &installation_id,
                    &ownership_root,
                    &executable,
                    command == "prepare-remove-runtime-access",
                    command == "prepare-verified-runtime-access",
                )?;
            }
            Ok(0)
        }
        Some("cancel-setup") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected cancel-setup argument");
            }
            windows_host::cancel_setup(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("setup") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected setup argument");
            }
            windows_host::setup_network(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("finish-setup") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected finish-setup argument");
            }
            windows_host::finish_setup(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("prepare-remove") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected prepare-remove argument");
            }
            windows_host::prepare_remove(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("remove") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected remove argument");
            }
            windows_host::remove_network(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("finish-remove") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            if args.next().is_some() {
                bail!("unexpected finish-remove argument");
            }
            windows_host::finish_remove(&installation_id, &ownership_root)?;
            Ok(0)
        }
        Some("authorize-runtime-access") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let ticket = args.next().context("missing verification connection")?;
            let verifier = args.next().context("missing verifier process")?.parse()?;
            let owner = args.next().context("missing owner process")?.parse()?;
            if args.next().is_some() {
                bail!("unexpected verified authorization argument");
            }
            windows_host::authorize_runtime_access(
                &installation_id,
                &ownership_root,
                &ticket,
                verifier,
                owner,
            )?;
            Ok(0)
        }
        Some("verify-runtime-access") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let ticket = args.next().context("missing verification connection")?;
            let owner = args.next().context("missing verification owner")?.parse()?;
            let encoded = args.next().context("missing verification specification")?;
            if args.next().is_some() {
                bail!("unexpected runtime verification argument");
            }
            Ok(windows_host::verify_runtime_access(
                &installation_id,
                &ownership_root,
                &ticket,
                owner,
                decode_launch_spec(&encoded)?,
            )? as i32)
        }
        Some("restrict-folder-writes") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let lease_id = args.next().context("missing command lease")?;
            let folder = args.next().context("missing target folder")?;
            if args.next().is_some() {
                bail!("unexpected folder restriction argument");
            }
            windows_host::restrict_folder_writes(&installation_id, &ownership_root, &lease_id, &folder)?;
            Ok(0)
        }
        Some("launch") => {
            let installation_id = args.next().context("missing installation identity")?;
            let ownership_root = args.next().context("missing ownership root")?;
            let encoded = args.next().context("missing launch specification")?;
            if args.next().is_some() {
                bail!("unexpected launch argument");
            }
            Ok(windows_host::launch(
                &installation_id,
                &ownership_root,
                decode_launch_spec(&encoded)?,
            )? as i32)
        }
        Some("supervise") => {
            let encoded = args.next().context("missing launch specification")?;
            if args.next().is_some() {
                bail!("unexpected supervise argument");
            }
            Ok(windows_host::supervise(decode_launch_spec(&encoded)?)? as i32)
        }
        _ => bail!(
            "usage: notebook-appcontainer-host <status|preflight-filesystem-acls|prepare-setup|cancel-setup|setup|finish-setup|prepare-remove|remove|finish-remove INSTALLATION_ID OWNERSHIP_ROOT|launch INSTALLATION_ID OWNERSHIP_ROOT SPEC|supervise SPEC>"
        ),
    }
}

#[cfg(not(windows))]
fn run() -> Result<i32> {
    bail!("notebook-appcontainer-host is only available on Windows")
}

fn main() {
    match run() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acl_preflight_spec_round_trips_all_authority_inputs() {
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"path":"C:\\resolved","access":"rw","requestedPath":"C:\\selected"}"#);
        let spec = decode_acl_preflight_spec(&encoded).unwrap();
        assert_eq!(spec.path, r"C:\resolved");
        assert_eq!(spec.access, "rw");
        assert_eq!(spec.requested_path.as_deref(), Some(r"C:\selected"));
    }

    #[test]
    fn acl_preflight_scope_defaults_to_tree_and_parses_target() {
        let deep: AclPreflightSpec =
            serde_json::from_value(serde_json::json!({"path": r"C:\data", "access": "rw"})).unwrap();
        assert_eq!(deep.scope, AclPreflightScope::Tree);

        let target: AclPreflightSpec = serde_json::from_value(
            serde_json::json!({"path": r"C:\data", "access": "rw", "scope": "target"}),
        )
        .unwrap();
        assert_eq!(target.scope, AclPreflightScope::Target);

        let tree: AclPreflightSpec = serde_json::from_value(
            serde_json::json!({"path": r"C:\data", "access": "rw", "scope": "tree"}),
        )
        .unwrap();
        assert_eq!(tree.scope, AclPreflightScope::Tree);

        assert!(
            serde_json::from_value::<AclPreflightSpec>(
                serde_json::json!({"path": r"C:\data", "access": "rw", "scope": "shallow"})
            )
            .is_err()
        );
    }

    #[test]
    fn acl_preflight_unc_detection_covers_native_and_extended_paths() {
        assert!(is_unc_path(r"\\server\share\folder"));
        assert!(is_unc_path(r"\\?\UNC\server\share\folder"));
        assert!(!is_unc_path(r"C:\Users\researcher\folder"));
        assert!(!is_unc_path(r"\\?\C:\Users\researcher\folder"));
    }

    #[test]
    fn acl_preflight_failure_has_the_documented_wire_shape() {
        let response = AclPreflightResponse {
            ok: false,
            error: Some(
                AclFailure::new(
                    "WINDOWS_ACL_ACCESS_DENIED",
                    r"C:\locked",
                    "rw",
                    "target",
                    "access denied",
                    "choose another folder",
                )
                .with_win32_code(5),
            ),
        };
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            serde_json::json!({
                "ok": false,
                "error": {
                    "code": "WINDOWS_ACL_ACCESS_DENIED",
                    "path": r"C:\locked",
                    "access": "rw",
                    "stage": "target",
                    "win32Code": 5,
                    "message": "access denied",
                    "remediation": "choose another folder"
                }
            })
        );
    }

    #[test]
    fn shared_parent_acl_grant_survives_denied_sibling() {
        let root = std::env::temp_dir().join(format!(
            "open-science-acl-shared-parent-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let allowed = root.join("allowed").join("resources");
        let denied = root.join("allowed").join("private");
        std::fs::create_dir_all(&allowed).unwrap();
        std::fs::create_dir_all(&denied).unwrap();
        let required_file = allowed.join("loop.R");
        std::fs::write(&required_file, b"# fixture\n").unwrap();
        let spec = LaunchSpec {
            executable: "Rscript.exe".into(),
            arguments: Vec::new(),
            verbatim_arguments: false,
            cwd: root.to_string_lossy().into_owned(),
            read_only_roots: vec![required_file.to_string_lossy().into_owned()],
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: vec![],
            read_write_roots: Vec::new(),
            denied_read_roots: vec![denied.to_string_lossy().into_owned()],
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };

        let grants = plan_writable_acl_grants(&spec).unwrap();
        assert_eq!(
            grants.get(&root.join("allowed").to_string_lossy().into_owned()),
            Some(&AclGrant::ReadOnlyDirectory)
        );
        assert!(!parent_acl_grant_is_denied(
            &root.join("allowed").to_string_lossy(),
            &spec.denied_read_roots
        ));
        assert!(parent_acl_grant_is_denied(
            &denied.to_string_lossy(),
            &spec.denied_read_roots
        ));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_read_only_root_is_not_replaced_by_nested_write_traversal() {
        let root = std::env::temp_dir().join(format!(
            "open-science-acl-nested-write-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let read_only = root.join("shared");
        let read_write = read_only.join("output");
        std::fs::create_dir_all(&read_write).unwrap();
        let spec = LaunchSpec {
            executable: "Rscript.exe".into(),
            arguments: Vec::new(),
            verbatim_arguments: false,
            cwd: root.to_string_lossy().into_owned(),
            read_only_roots: vec![read_only.to_string_lossy().into_owned()],
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: vec![],
            read_write_roots: vec![read_write.to_string_lossy().into_owned()],
            denied_read_roots: Vec::new(),
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };

        let grants = plan_writable_acl_grants(&spec).unwrap();

        assert!(!grants.contains_key(&read_only.to_string_lossy().into_owned()));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn optional_read_only_tree_survives_required_parent_traversal() {
        let root = std::env::temp_dir().join(format!(
            "open-science-acl-optional-parent-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let optional = root.join("runtime");
        let required = optional.join("bin").join("Rscript.exe");
        std::fs::create_dir_all(required.parent().unwrap()).unwrap();
        std::fs::write(&required, b"fixture").unwrap();
        let spec = LaunchSpec {
            executable: "Rscript.exe".into(),
            arguments: Vec::new(),
            verbatim_arguments: false,
            cwd: root.to_string_lossy().into_owned(),
            read_only_roots: vec![required.to_string_lossy().into_owned()],
            optional_read_only_roots: vec![optional.to_string_lossy().into_owned()],
            optional_read_write_roots: vec![],
            read_write_roots: Vec::new(),
            denied_read_roots: Vec::new(),
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };

        let mut grants = BTreeMap::from([(
            optional.to_string_lossy().into_owned(),
            AclGrant::ReadOnlyTree,
        )]);
        for (path, access) in plan_writable_acl_grants(&spec).unwrap() {
            merge_acl_grant(&mut grants, path, access);
        }

        assert_eq!(
            grants.get(&optional.to_string_lossy().into_owned()),
            Some(&AclGrant::ReadOnlyTree)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_command_line_preserves_spaces_quotes_and_trailing_slashes() {
        let spec = LaunchSpec {
            executable: "C:\\Program Files\\PowerShell\\pwsh.exe".into(),
            arguments: vec!["-Command".into(), "Write-Output \"hello\"\\".into()],
            verbatim_arguments: false,
            cwd: "C:\\workspace".into(),
            read_only_roots: Vec::new(),
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: vec![],
            read_write_roots: Vec::new(),
            denied_read_roots: Vec::new(),
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };
        assert_eq!(
            command_line(&spec),
            "\"C:\\Program Files\\PowerShell\\pwsh.exe\" -Command \"Write-Output \\\"hello\\\"\\\\\""
        );
    }

    #[test]
    fn windows_command_line_preserves_pre_escaped_batch_arguments() {
        let spec = LaunchSpec {
            executable: "C:\\Windows\\System32\\cmd.exe".into(),
            arguments: vec![
                "/d".into(),
                "/s".into(),
                "/c".into(),
                "\"C:\\runtime^ path\\python.cmd ^\"C:\\app^ path\\loop.py^\"\"".into(),
            ],
            verbatim_arguments: true,
            cwd: "C:\\workspace".into(),
            read_only_roots: Vec::new(),
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: vec![],
            read_write_roots: Vec::new(),
            denied_read_roots: Vec::new(),
            denied_write_roots: Vec::new(),
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };
        assert_eq!(
            command_line(&spec),
            "C:\\Windows\\System32\\cmd.exe /d /s /c \"C:\\runtime^ path\\python.cmd ^\"C:\\app^ path\\loop.py^\"\""
        );
    }

    #[test]
    fn launch_spec_uses_camel_case_fields() {
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            br#"{"executable":"cmd.exe","arguments":[],"cwd":"C:\\w","readOnlyRoots":[],"readWriteRoots":[],"deniedReadRoots":[],"deniedWriteRoots":[]}"#,
        );
        let decoded = decode_launch_spec(&encoded).unwrap();
        assert_eq!(decoded.executable, "cmd.exe");
    }

    #[test]
    fn ownership_json_accepts_windows_powershell_utf8_bom() {
        let json = b"\xef\xbb\xbf{\"state\":\"creating\"}";
        let value: serde_json::Value = serde_json::from_slice(strip_utf8_bom(json)).unwrap();
        assert_eq!(value["state"], "creating");
    }

    #[test]
    fn icacls_access_denied_uses_a_stable_marker() {
        assert_eq!(
            icacls_error_marker(Some(5)),
            Some(WINDOWS_ACL_ACCESS_DENIED_MARKER)
        );
        assert_eq!(
            icacls_error_marker(Some(3)),
            Some(WINDOWS_ACL_TARGET_MISSING_MARKER)
        );
        assert_eq!(
            icacls_error_marker(None),
            Some(WINDOWS_ACL_OPERATION_FAILED_MARKER)
        );
    }

    #[test]
    fn native_acl_hresult_uses_the_same_stable_markers() {
        assert_eq!(
            acl_error_marker(0x8007_0005),
            WINDOWS_ACL_ACCESS_DENIED_MARKER
        );
        assert_eq!(
            acl_error_marker(0x8007_0002),
            WINDOWS_ACL_TARGET_MISSING_MARKER
        );
        assert_eq!(
            acl_error_marker(0x8007_0006),
            WINDOWS_ACL_OPERATION_FAILED_MARKER
        );
    }

    #[test]
    fn command_capability_names_bind_the_installation_and_lease() {
        let installation_id = "0123456789abcdef01234567";
        let lease_id = "01234567-89ab-cdef-0123-456789abcdef";
        assert!(valid_lease_id(lease_id));
        assert_eq!(
            command_capability_name(installation_id, lease_id),
            "open-science.notebook.0123456789abcdef01234567.01234567-89ab-cdef-0123-456789abcdef"
        );
        assert!(!valid_lease_id("../../receipt"));
        assert!(!valid_lease_id("01234567-89ab-cdef-0123-456789abcdeg"));
    }

    #[test]
    fn writable_acl_projection_stops_at_protected_descendants() {
        let root = std::env::temp_dir().join(format!(
            "open-science-acl-plan-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let workspace = root.join("workspace");
        let source = workspace.join("src");
        let git = workspace.join(".git");
        let config = git.join("config");
        let hooks = git.join("hooks");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&hooks).unwrap();
        std::fs::write(&config, b"[core]\n").unwrap();
        let spec = LaunchSpec {
            executable: "cmd.exe".into(),
            arguments: Vec::new(),
            verbatim_arguments: false,
            cwd: workspace.to_string_lossy().into_owned(),
            read_only_roots: Vec::new(),
            optional_read_only_roots: Vec::new(),
            optional_read_write_roots: vec![],
            read_write_roots: vec![workspace.to_string_lossy().into_owned()],
            denied_read_roots: Vec::new(),
            denied_write_roots: vec![git.to_string_lossy().into_owned()],
            termination_proof_path: None,
            termination_proof_token: None,
            termination_request_path: None,
            shell_control_pipe: None,
        };

        let grants = plan_writable_acl_grants(&spec).unwrap();

        assert_eq!(grants.get(&spec.cwd), Some(&AclGrant::ModifyTree));
        assert!(!grants.contains_key(&source.to_string_lossy().into_owned()));
        assert_eq!(
            grants.get(&git.to_string_lossy().into_owned()),
            Some(&AclGrant::ReadOnlyTree)
        );
        assert!(!grants.contains_key(&config.to_string_lossy().into_owned()));
        assert!(!grants.contains_key(&hooks.to_string_lossy().into_owned()));
        std::fs::remove_dir_all(root).unwrap();
    }
}
