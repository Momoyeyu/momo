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
        #[cfg(unix)]
        if let Some(pid) = self.child.id().filter(|&pid| pid > 1) {
            // Waiting normally would release the leader's PID before we could
            // reap helpers left behind by an MCP launcher or a crashed worker.
            drop(self.child.stdin.take());
            let exited = timeout(grace, group_leader_exited(pid)).await;
            if !matches!(exited, Ok(Err(_))) {
                let group = pid as libc::pid_t;
                // SAFETY: process_group(0) created this launch's group. WNOWAIT
                // keeps its leader reserved through the last group signal.
                unsafe { libc::kill(-group, libc::SIGKILL) };
                let drained = timeout(Duration::from_secs(2), async {
                    let status = self.child.wait().await?;
                    // wait() reaps only the leader. A helper may still hold a
                    // file or bind a port until the group finishes exiting.
                    while !group_gone(group) {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                    Ok::<_, std::io::Error>(status)
                })
                .await;
                return exited.is_ok() && matches!(drained, Ok(Ok(s)) if s.success());
            }
            // Without proof of group ownership, retire only the direct child.
            // A missing group check cannot certify the probe's cleanup.
            if let Ok(Ok(_)) = timeout(grace, self.child.wait()).await {
                return false;
            }
        }
        #[cfg(not(unix))]
        if let Ok(Ok(status)) = timeout(grace, self.child.wait()).await {
            return status.success();
        }
        let _ = self.child.start_kill();
        let _ = timeout(Duration::from_secs(2), self.child.wait()).await;
        false
    }
}

#[cfg(unix)]
fn group_gone(group: libc::pid_t) -> bool {
    // The leader has been reaped. Never signal a potentially recycled ID.
    // SAFETY: signal zero only tests existence. EPERM is not proof of exit.
    (unsafe { libc::kill(-group, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(unix)]
async fn group_leader_exited(pid: u32) -> std::io::Result<()> {
    loop {
        // Poll only during the bounded drain. A blocking waitid could keep a
        // thread alive after cancellation. Zero si_pid means no exit yet.
        // SAFETY: waitid writes to an initialized, exclusively owned siginfo.
        let (result, reported) = unsafe {
            let mut info = std::mem::zeroed::<libc::siginfo_t>();
            let result = libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
            );
            (result, info.si_pid())
        };
        if result == 0 && reported == pid as libc::pid_t {
            return Ok(());
        }
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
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

    #[cfg(unix)]
    #[tokio::test]
    async fn exiting_leader_retires_only_its_own_helpers() {
        use tokio::io::AsyncReadExt;

        // A stdio tool launcher can exit while its helper still holds a pipe.
        // EOF proves the helper exited without looking up or killing a saved PID.
        let mut neighbor = Owned::launch(Command::new("/bin/cat")).unwrap();
        for status in [0, 1] {
            let mut command = Command::new("/bin/sh");
            command
                .arg("-c")
                .arg(format!("sleep 10 & echo started; exit {status}"));
            let mut process = Owned::launch(command).unwrap();
            let mut pipe = process.child.stdout.take().unwrap();
            let group = process.child.id().unwrap() as libc::pid_t;
            assert_eq!(process.retire(Duration::from_secs(3)).await, status == 0);
            // A delayed EOF alone used to hide the gap before resources
            // became available to the next probe.
            assert!(group_gone(group), "process group survived retirement");
            let mut output = String::new();
            timeout(Duration::from_secs(2), pipe.read_to_string(&mut output))
                .await
                .expect("a helper survived the launcher")
                .unwrap();
            assert_eq!(output.trim(), "started");
            assert!(neighbor.child.try_wait().unwrap().is_none());
        }
        assert!(neighbor.retire(Duration::from_secs(3)).await);
    }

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
