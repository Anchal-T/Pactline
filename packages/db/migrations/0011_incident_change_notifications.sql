CREATE OR REPLACE FUNCTION notify_incident_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  change_type text;
  incident_id text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    change_type := 'incident_created';
    incident_id := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    change_type := 'incident_deleted';
    incident_id := OLD.id;
  ELSE
    change_type := 'incident_updated';
    incident_id := NEW.id;
  END IF;

  PERFORM pg_notify(
    'pactline_incident_changes',
    json_build_object('type', change_type, 'incidentId', incident_id)::text
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER incidents_notify_change
AFTER INSERT OR UPDATE OR DELETE ON incidents
FOR EACH ROW
EXECUTE FUNCTION notify_incident_change();
