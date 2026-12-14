const malaysianTime = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kuala_Lumpur' });

export const formatTime = (iso: string): string => malaysianTime.format(new Date(iso));
