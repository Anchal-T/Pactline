import type { Metadata } from "next";
import { IncidentDetailView } from "@/components/incidents/incident-detail-view";

export const metadata: Metadata = { title: "Incident Detail" };

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function IncidentDetailPage({ params }: PageProps) {
  const { id } = await params;
  return <IncidentDetailView incidentId={id} />;
}
