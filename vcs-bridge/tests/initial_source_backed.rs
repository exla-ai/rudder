//! Root-only Linux storage/jj COMPONENT tests. These use the strict production
//! baked descriptor reader and real preparation/retention APIs. They issue no
//! RuntimeImageClient, Root mount, PG, task, SDK or execution authority.
#![cfg(all(feature="jj",target_os="linux"))]
mod common;

// These remain storage/jj component tests. No fixture path or canonical tree
// grants Native source, project, task, mount or Journal acceptance authority.

