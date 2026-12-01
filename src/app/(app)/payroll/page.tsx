import type { Metadata } from "next";
import View from "@/ui/views/Payroll";

export const metadata: Metadata = { title: "Payroll" };
export default function Page() { return <View />; }
