use super::supervisor::{GroupUsage, SystemUsage, trace};
use std::{
    io, mem,
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::Path,
    process::{Child, Command, Stdio},
    ptr,
    sync::mpsc,
    time::Duration,
};
use tauri::{Url, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, ICoreWebView2Environment8,
};
use windows_core::Interface;
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE},
    System::{
        IO::{CreateIoCompletionPort, GetQueuedCompletionStatus},
        JobObjects::*,
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::{
            CREATE_NO_WINDOW, GetSystemTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

pub(super) struct Group {
    job: KernelHandle,
    notifications: KernelHandle,
}

impl Group {
    pub(super) fn launch(
        executable: &Path,
        profile: &Path,
        memory: usize,
        _deadline: Duration,
        probe: &str,
    ) -> io::Result<(Child, Self)> {
        // SAFETY: Null attributes and name create a private, noninheritable job handle.
        let job = KernelHandle::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) })?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_JOB_MEMORY;
        limits.JobMemoryLimit = memory;
        // SAFETY: The information class matches the type supplied in each call.
        let notifications = unsafe {
            set_job_information(job.0, JobObjectExtendedLimitInformation, &limits)?;
            let port = KernelHandle::new(CreateIoCompletionPort(
                INVALID_HANDLE_VALUE,
                ptr::null_mut(),
                0,
                1,
            ))?;
            let settings = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
                CompletionKey: job.0,
                CompletionPort: port.0,
            };
            set_job_information(
                job.0,
                JobObjectAssociateCompletionPortInformation,
                &settings,
            )?;
            port
        };
        let mut child = Command::new(executable)
            .arg("--mermaid-renderer-child")
            .arg(profile)
            .env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
            .env_remove("WEBVIEW2_USER_DATA_FOLDER")
            .env("QUICKOPENMD_RENDERER_PROBE", probe)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        // SAFETY: Both handles are live. The child is waiting for its startup byte.
        if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
            let error = io::Error::last_os_error();
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok((child, Self { job, notifications }))
    }

    pub(super) fn verify(&mut self, message: &[u8]) -> io::Result<()> {
        let pids: Vec<u32> = serde_json::from_slice(message)?;
        if pids.is_empty() {
            return Err(io::Error::other("WebView2 reported no renderer processes"));
        }
        trace(format_args!(
            "WebView2 reported browser and child PIDs {pids:?}"
        ));
        for pid in pids {
            // SAFETY: Each handle is checked and then closed by its owner.
            let process = KernelHandle::new(unsafe {
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
            })?;
            let mut inside = 0;
            if unsafe { IsProcessInJob(process.0, self.job.0, &mut inside) } == 0 {
                return Err(io::Error::last_os_error());
            }
            if inside == 0 {
                return Err(io::Error::other(format!(
                    "WebView2 process {pid} is outside the renderer job"
                )));
            }
        }
        Ok(())
    }

    pub(super) fn memory_exhausted(&self) -> bool {
        // Defined by the Windows SDK in winnt.h and absent from windows-sys 0.61.
        const JOB_OBJECT_MSG_JOB_MEMORY_LIMIT: u32 = 10;
        let (mut message, mut key, mut info) = (0, 0, ptr::null_mut());
        // SAFETY: The completion port is live and the output pointers refer to stack locals.
        while unsafe {
            GetQueuedCompletionStatus(self.notifications.0, &mut message, &mut key, &mut info, 0)
        } != 0
        {
            if message == JOB_OBJECT_MSG_JOB_MEMORY_LIMIT {
                return true;
            }
        }
        false
    }

    pub(super) fn exited_for_memory(&self) -> bool {
        self.memory_exhausted()
    }

    pub(super) fn usage(&self) -> Option<GroupUsage> {
        #[derive(Default)]
        #[repr(C)]
        struct JobMemory {
            current: u64,
            peak: u64,
        }
        // JobObjectMemoryUsageInformation reports current and peak job commit.
        const JOB_OBJECT_MEMORY_USAGE_INFORMATION: JOBOBJECTINFOCLASS = 28;
        let memory = unsafe { self.query::<JobMemory>(JOB_OBJECT_MEMORY_USAGE_INFORMATION) }?;
        let cpu = unsafe {
            self.query::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(
                JobObjectBasicAccountingInformation,
            )
        }?;
        let ticks = cpu.TotalUserTime.saturating_add(cpu.TotalKernelTime) as u64;
        Some(GroupUsage {
            cpu: Duration::from_nanos(ticks.saturating_mul(100)),
            memory: memory.current,
        })
    }

    pub(super) fn terminate(&self) {
        // SAFETY: The job handle remains valid until after this call returns.
        unsafe { TerminateJobObject(self.job.0, 1) };
    }

    unsafe fn query<T: Default>(&self, class: JOBOBJECTINFOCLASS) -> Option<T> {
        let mut value = T::default();
        // SAFETY: Each caller supplies the structure for the requested information class.
        let success = unsafe {
            QueryInformationJobObject(
                self.job.0,
                class,
                ptr::from_mut(&mut value).cast(),
                mem::size_of_val(&value) as u32,
                ptr::null_mut(),
            )
        };
        (success != 0).then_some(value)
    }
}

unsafe fn set_job_information<T>(
    job: HANDLE,
    class: JOBOBJECTINFOCLASS,
    value: &T,
) -> io::Result<()> {
    // SAFETY: The caller selects the information class for the structure being passed.
    if unsafe {
        SetInformationJobObject(
            job,
            class,
            ptr::from_ref(value).cast(),
            mem::size_of_val(value) as u32,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct KernelHandle(HANDLE);

impl KernelHandle {
    fn new(handle: HANDLE) -> io::Result<Self> {
        if handle.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(handle))
        }
    }
}

impl Drop for KernelHandle {
    fn drop(&mut self) {
        // SAFETY: This is the unique owner of a valid kernel handle.
        unsafe { CloseHandle(self.0) };
    }
}

pub(super) fn system_usage() -> Option<SystemUsage> {
    let (mut idle, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    let mut memory = MEMORYSTATUSEX {
        dwLength: mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: The buffers have the documented sizes and are writable throughout the calls.
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0
        || unsafe { GlobalMemoryStatusEx(&mut memory) } == 0
    {
        return None;
    }
    let ticks =
        |value: FILETIME| (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime);
    Some(SystemUsage {
        cpu_total: ticks(kernel) + ticks(user),
        cpu_idle: ticks(idle),
        memory_total: memory.ullTotalPhys,
        memory_available: memory.ullAvailPhys,
    })
}

pub(super) fn prepare_webview(window: &WebviewWindow, page: &Url) -> tauri::Result<Vec<u32>> {
    let origin = page.origin();
    crate::viewer_window::protect_webview2_requests(
        window,
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        move |url| url.origin() == origin,
    )?;
    let (send, receive) = mpsc::channel();
    window.with_webview(move |platform| {
        // SAFETY: Tauri calls this on the WebView2 COM thread.
        let result = unsafe {
            (|| -> windows_core::Result<Vec<u32>> {
                let mut browser = 0;
                platform
                    .controller()
                    .CoreWebView2()?
                    .BrowserProcessId(&mut browser)?;
                let mut pids = vec![browser];
                if let Ok(environment) = platform.environment().cast::<ICoreWebView2Environment8>()
                {
                    let infos = environment.GetProcessInfos()?;
                    let mut count = 0;
                    infos.Count(&mut count)?;
                    for index in 0..count {
                        let mut pid = 0;
                        infos.GetValueAtIndex(index)?.ProcessId(&mut pid)?;
                        pids.push(pid as u32);
                    }
                }
                pids.sort_unstable();
                pids.dedup();
                Ok(pids)
            })()
        };
        let _ = send.send(result.map_err(|error| error.to_string()));
    })?;
    Ok(receive
        .recv()
        .map_err(io::Error::other)?
        .map_err(io::Error::other)?)
}
