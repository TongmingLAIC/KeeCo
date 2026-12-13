import { Alert as AntAlert, type AlertProps } from 'antd';
import { isReportedOutageText, useServiceUnavailable } from '../../shared/api/serviceAvailability';

/** Errors and warnings have a visual status cue across every host. */
export function Alert(props: AlertProps) {
  const unavailable = useServiceUnavailable();
  // The shell already states an outage; an alert that only repeats it stays out of the way.
  if (
    unavailable &&
    props.type === 'error' &&
    !props.description &&
    !props.action &&
    isReportedOutageText(props.title ?? props.message)
  )
    return null;
  return <AntAlert showIcon {...props} />;
}
