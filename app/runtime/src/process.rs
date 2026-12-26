//! Child ownership is per launch. An application exit must never kill another
//! copy of momo or a process found by name or by a recycled port number.
use crate::Error;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    process::{Child, Command},
    time::timeout,
};

#[derive(Clone, Debug)]
pub struct Resources {
    pub root: PathBuf,
    pub data: PathBuf,
}

impl Resources {
    pub fn new(root: impl Into<PathBuf>, data: impl Into<PathBuf>) -> Result<Self, Error> {
        let paths = Self {
            root: root.into().canonicalize()?,
            data: data.into(),
        };
        if !paths.data.is_absolute() {
            return Err(Error::Contract);
        }
        for path in [
            paths.backend(),
            paths.node(),
            paths.root.join("plugin-host/src/index.mjs"),
            paths.root.join("plugin-host/src/core/mcp/sdk.mjs"),
            paths.root.join("plugin-host/licenses/mcp.txt"),
            paths.root.join("models/resource-manifest.json"),
            paths.root.join("harness/cli.mjs"),
            #[cfg(target_os = "macos")]
            paths.root.join("helpers/momo-native-control"),
        ] {
            if !path.is_file() || !path.canonicalize()?.starts_with(&paths.root) {
                return Err(Error::MissingResources);
            }
        }
        Ok(paths)
    }

    pub fn backend(&self) -> PathBuf {
        self.root.join(if cfg!(windows) {
            "backend/momo-backend.exe"
        } else {
            "backend/momo-backend"
        })
    }

    pub fn node(&self) -> PathBuf {
        self.root.join(if cfg!(windows) {
            "node/node.exe"
        } else {
            "node/bin/node"
        })
    }

    pub(crate) fn domain(&self, nonce: &str) -> Result<Command, Error> {
        let mut command = clean_command(&self.backend());
        command
            .arg("--data-dir")
            .arg(&self.data)
            .arg("--resources-dir")
            .arg(self.root.join("models"))
            .arg("--stdio")
            .env("MOMO_DESKTOP_NONCE", nonce)
            .env("MOMO_DESKTOP_TOKEN", secret()?);
        Ok(command)
    }

    pub(crate) fn node_command(&self, plugin: bool) -> Command {
        let mut command = clean_command(&self.node());
        if plugin {
            command.arg(self.root.join("plugin-host/src/index.mjs"));
            #[cfg(target_os = "macos")]
            command.env(
                "MOMO_NATIVE_CONTROL_EXECUTABLE",
                self.root.join("helpers/momo-native-control"),
            );
        } else {
            command.arg(self.root.join("harness/cli.mjs"));
        }
        command
    }
}

fn clean_command(executable: &Path) -> Command {
    let mut command = Command::new(executable);
    command.env_clear();
    // Keep OS conventions and trust roots. Never copy model credentials,
    // interpreter startup flags or handles from the development shell.
    for key in [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "LC_ALL",
        "SystemRoot",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "COMSPEC",
        "PATHEXT",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "PROGRAMDATA",
        "ProgramFiles",
        "WINDIR",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_RUNTIME_DIR",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "DBUS_SESSION_BUS_ADDRESS",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
}

pub(crate) fn secret() -> Result<String, Error> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| Error::Stopped)?;
    use std::fmt::Write;
    let mut value = String::with_capacity(64);
    for byte in random {
        write!(value, "{byte:02x}").unwrap();
    }
    Ok(value)
}

pub(crate) struct Owned {
    pub child: Child,
    #[cfg(windows)]
    _job: Job,
}

impl Owned {
    pub fn launch(mut command: Command) -> Result<Self, Error> {
        command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        let child = command.spawn()?;
        #[cfg(windows)]
        let job = Job::attach(&child)?;
        Ok(Self {
            child,
            #[cfg(windows)]
            _job: job,
        })
    }

    pub async fn retire(&mut self, grace: Duration) -> bool {
        if let Ok(Ok(status)) = timeout(grace, self.child.wait()).await {
            return status.success();
        }
        #[cfg(unix)]
        if let Some(pid) = self.child.id() {
            // The child owns its group, and remains unreaped until wait below.
            // SAFETY: only this launch's group is targeted.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = self.child.start_kill();
        let _ = timeout(Duration::from_secs(2), self.child.wait()).await;
        false
    }
}

#[cfg(windows)]
struct Job {
    // Closing the last handle reaps the owned process tree.
    _handle: std::os::windows::io::OwnedHandle,
}

#[cfg(windows)]
impl Job {
    fn attach(child: &Child) -> Result<Self, Error> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::System::JobObjects::*;
        let process = child.raw_handle().ok_or(Error::Stopped)?;
        // SAFETY: the child and job handle stay live throughout assignment.
        // The handle is exclusively owned and closes on every return path.
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(std::io::Error::last_os_error().into());
            }
            let job = OwnedHandle::from_raw_handle(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            ) == 0
                || AssignProcessToJobObject(job.as_raw_handle(), process) == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(Self { _handle: job })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_hung_child_is_reaped_before_the_owner_returns() {
        const FLAG: &str = "MOMO_TEST_HUNG_CHILD";
        if std::env::var_os(FLAG).is_some() {
            // Spawn only this test, without a shell or external service.
            std::thread::sleep(Duration::from_secs(15));
            return;
        }
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "process::tests::a_hung_child_is_reaped_before_the_owner_returns",
            ])
            .env(FLAG, "1");
        let mut process = Owned::launch(command).unwrap();
        let graceful = timeout(
            Duration::from_secs(4),
            process.retire(Duration::from_millis(120)),
        )
        .await
        .unwrap();
        assert!(!graceful);
        assert!(process.child.id().is_none());
    }
}
