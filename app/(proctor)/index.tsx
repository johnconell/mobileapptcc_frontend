import React from 'react';
import { Redirect } from 'expo-router';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';

export default function ProctorIndex() {
  const profile = useProctorStore((s) => s.profile);
  if (!profile) {
    console.info('[PROCTOR LOGOUT] routing to Landing from logged-out index');
    return <Redirect href={{ pathname: '/', params: { stay: '1', from: 'logout' } }} />;
  }
  return <Redirect href="/(proctor)/(tabs)/dashboard" />;
}
