"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

import { DESKTOP_LANDING_PATH, DESKTOP_MODE } from "@/lib/desktop";

export default function Home() {
  const router = useRouter();

  useEffect(() => {
    router.replace(DESKTOP_MODE ? DESKTOP_LANDING_PATH : "/login");
  }, [router]);

  return null;
}
