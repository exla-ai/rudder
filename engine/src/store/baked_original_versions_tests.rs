use super::*;
#[test]fn restoring_payload_and_mode_does_not_restore_original_version_authority(){let f=Fixture::new(b"manifest".to_vec());let source=f.capture();let path=f.object_path(&f.payload);
    f.rewrite_file(&path,&vec![b'Y';128*1024]);f.rewrite_file(&path,&vec![b'X';128*1024]);let mut read=None;
    assert!(source.read_object_retaining(&mut read,f.payload.clone(),Clock::new()).is_err());assert!(read.as_ref().unwrap().file.is_some());assert!(read.as_ref().unwrap().verified_bytes().is_err());}
#[test]fn missing_original_leaf_during_capture_keeps_partial_catalog_and_refuses_ready(){let f=Fixture::new(b"manifest".to_vec());let path=f.object_path(&f.payload);let shard=path.parent().unwrap();fs::set_permissions(shard,fs::Permissions::from_mode(0o755)).unwrap();fs::remove_file(&path).unwrap();fs::set_permissions(shard,fs::Permissions::from_mode(0o555)).unwrap();
    let(root,inventory)=f.fds();let mut out=None;assert!(BakedImageCas::capture_owned(&mut out,root,inventory,f.catalog.clone(),Clock::new(),f.owner).is_err());let actual=out.as_ref().unwrap();assert!(actual.inventory_data().is_err());assert!(actual.state.lock().unwrap().failed);}

#[test]fn physical_read_version_mismatch_survives_cancellation_at_error_observation(){
    let f=Fixture::new(b"manifest".to_vec());let source=f.capture();let original=Clock::new();
    *source.cancel_after_physical_failure.lock().unwrap()=Some(original.cancelled.clone());
    f.rewrite_file(&f.object_path(&f.payload),&vec![b'Y';128*1024]);let mut read=None;
    assert!(source.read_object_retaining(&mut read,f.payload.clone(),original.clone()).is_err());
    assert!(original.cancelled.load(Ordering::Acquire));assert!(source.physical_failed.load(Ordering::Acquire));
    assert!(source.state.lock().unwrap().failed);assert!(read.as_ref().unwrap().file.is_some());assert!(read.as_ref().unwrap().verified_bytes().is_err());
    assert!(source.assert_current(&*Clock::new()).is_err());let mut other=None;
    assert!(source.read_manifest_retaining(&mut other,Clock::new()).is_err());
}

#[test]fn pure_mid_read_cancellation_does_not_become_physical_source_failure(){
    let f=Fixture::new(b"manifest".to_vec());let source=f.capture();let original=Clock::new();
    let mut retained=Some(BakedImageRead::stage(source.clone(),f.payload.clone(),false,original.clone()));
    retained.as_mut().unwrap().cancel_after_first_chunk=Some(original.cancelled.clone());
    assert!(retained.as_mut().unwrap().run().is_err());assert!(original.cancelled.load(Ordering::Acquire));
    assert!(!source.physical_failed.load(Ordering::Acquire));assert!(!source.state.lock().unwrap().failed);
    assert!(retained.as_ref().unwrap().file.is_some());assert!(retained.as_ref().unwrap().verified_bytes().is_err());
    source.assert_current(&*Clock::new()).unwrap();let mut other=None;
    source.read_manifest_retaining(&mut other,Clock::new()).unwrap();assert_eq!(other.as_ref().unwrap().verified_bytes().unwrap(),b"manifest");
}
