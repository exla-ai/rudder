//! Whether the machine has memory for one more plan agent. Plans have no fixed
//! limit on how many agents run at once; what an agent costs is memory, for
//! its CLI and the MCP servers it starts.
use super::*;

/// What one agent grows to, with its MCP servers.
const AGENT_MB: u64 = 1024;
/// How long an agent takes to grow to it. Until then the memory it will use
/// still reads as available.
const AGENT_GROWTH: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MachineMemory {
    pub(crate) total_mb: u64,
    pub(crate) available_mb: u64,
}

impl MachineMemory {
    /// Room for another agent, keeping a tenth of the machine free for the
    /// ones already running.
    pub(crate) fn fits_another(self, still_growing: usize) -> bool {
        self.available_mb >= self.total_mb / 10 + AGENT_MB * (still_growing as u64 + 1)
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn machine_memory() -> Result<MachineMemory, String> {
    let raw = fs::read_to_string("/proc/meminfo").map_err(|error| format!("/proc/meminfo: {error}"))?;
    let mb = |key: &str| {
        raw.lines()
            .find_map(|line| line.strip_prefix(key)?.trim().strip_suffix(" kB")?.parse::<u64>().ok())
            .map(|kb| kb / 1024)
            .ok_or_else(|| format!("/proc/meminfo has no {key}"))
    };
    Ok(MachineMemory { total_mb: mb("MemTotal:")?, available_mb: mb("MemAvailable:")? })
}

#[cfg(target_os = "macos")]
pub(crate) fn machine_memory() -> Result<MachineMemory, String> {
    // The share of memory macOS can hand out without swapping, as
    // `memory_pressure` prints it.
    let percent = sysctl::<libc::c_int>(c"kern.memorystatus_level")? as u64;
    let total_mb = sysctl::<u64>(c"hw.memsize")? / (1024 * 1024);
    Ok(MachineMemory { total_mb, available_mb: total_mb * percent / 100 })
}

#[cfg(target_os = "macos")]
fn sysctl<T: Default>(name: &std::ffi::CStr) -> Result<T, String> {
    let mut value = T::default();
    let mut size = std::mem::size_of::<T>();
    let status = unsafe {
        libc::sysctlbyname(name.as_ptr(), (&mut value as *mut T).cast(), &mut size, std::ptr::null_mut(), 0)
    };
    if status != 0 || size != std::mem::size_of::<T>() {
        return Err(format!("sysctl {name:?}: {}", io::Error::last_os_error()));
    }
    Ok(value)
}

impl App {
    /// May a plan start one more agent now? A plan with nothing running always
    /// may: other programs can hold the memory for good, and it must move.
    pub(crate) fn room_for_plan_agent(&mut self) -> bool {
        self.recent_plan_launches.retain(|at| at.elapsed() < AGENT_GROWTH);
        if self.running_plan_agents() == 0 {
            return true;
        }
        match (self.machine_memory)() {
            Ok(memory) => memory.fits_another(self.recent_plan_launches.len()),
            Err(error) => {
                self.push_activity(format!("plan held: could not read this machine's memory: {error}"));
                false
            }
        }
    }
}
