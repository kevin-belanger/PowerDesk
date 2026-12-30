"""Isolated IMAP/SMTP helper. Credentials and operations arrive through a private temporary file."""
import email
from email import policy
from email.message import EmailMessage
import imaplib
import json
import re
import smtplib
import ssl
from pathlib import Path

BASE = Path("/transfer")
MAX = 8 * 1024 * 1024
ctx = ssl.create_default_context()

def quote(value):
    if not isinstance(value, str) or len(value) > 512 or any(c in value for c in "\r\n\0"):
        raise ValueError("Valeur IMAP invalide.")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'

def checked(result):
    if result[0] != "OK":
        raise ValueError("Le serveur IMAP a refusé l’opération.")
    return result[1]

def uid(arg):
    value = str(arg)
    if not re.fullmatch(r"[1-9][0-9]{0,9}", value):
        raise ValueError("UID invalide.")
    return value

def message(client, value):
    size = checked(client.uid("FETCH", uid(value), "(RFC822.SIZE)"))
    match = re.search(rb"RFC822\.SIZE (\d+)", b" ".join(x for x in size if isinstance(x, bytes)))
    if not match or int(match[1]) > MAX:
        raise ValueError("Courriel absent ou supérieur à 8 Mio.")
    data = checked(client.uid("FETCH", uid(value), "(BODY.PEEK[])"))
    raw = next((x[1] for x in data if isinstance(x, tuple)), None)
    if raw is None or len(raw) > MAX:
        raise ValueError("Courriel absent ou trop volumineux.")
    return email.message_from_bytes(raw, policy=policy.default)

def smtp(cfg):
    host, port = cfg["smtpHost"], cfg["smtpPort"]
    client = smtplib.SMTP_SSL(host, port, timeout=20, context=ctx) if cfg["smtpMode"] == "tls" else smtplib.SMTP(host, port, timeout=20)
    try:
        if cfg["smtpMode"] == "starttls":
            client.ehlo(); client.starttls(context=ctx); client.ehlo()
        client.login(cfg["username"], cfg["password"])
        return client
    except Exception:
        client.close(); raise

def imap(cfg):
    client = imaplib.IMAP4_SSL(cfg["imapHost"], cfg["imapPort"], ssl_context=ctx, timeout=20) if cfg["imapMode"] == "tls" else imaplib.IMAP4(cfg["imapHost"], cfg["imapPort"], timeout=20)
    try:
        if cfg["imapMode"] == "starttls":
            client.starttls(ssl_context=ctx)
        client.login(cfg["username"], cfg["password"])
        return client
    except Exception:
        client.shutdown(); raise

def main(cfg, action, args):
    if action == "send":
        msg = EmailMessage()
        msg["From"] = cfg["fromAddress"]
        msg["To"] = args["to"]
        if args.get("cc"): msg["Cc"] = args["cc"]
        msg["Subject"] = args["subject"]
        msg.set_content(args["body"])
        if args.get("attachmentName"):
            data = (BASE / "upload").read_bytes()
            if len(data) > MAX: raise ValueError("Pièce jointe trop volumineuse.")
            msg.add_attachment(data, maintype="application", subtype="octet-stream", filename=args["attachmentName"])
        with smtp(cfg) as client:
            refused = client.send_message(msg)
            if refused: raise ValueError("Certains destinataires ont été refusés par le serveur SMTP.")
        return {"sent": True}
    if action == "test":
        with imap(cfg) as client: checked(client.noop())
        with smtp(cfg) as client: client.noop()
        return {"ok":True}
    with imap(cfg) as client:
        if action == "folders":
            return {"folders":[v.decode("utf-8","replace") for v in checked(client.list()) if isinstance(v,bytes)][:250]}
        checked(client.select(quote(args.get("folder","INBOX")), readonly=action not in ("mark_read","move")))
        if action == "search":
            criteria=[]
            for field in ("FROM","TO","SUBJECT","TEXT"):
                value=args.get(field.lower())
                if value: criteria.extend([field,quote(value).encode("utf-8")])
            if args.get("unread"): criteria.append("UNSEEN")
            if not criteria: criteria=["ALL"]
            ids=checked(client.uid("SEARCH","CHARSET","UTF-8",*criteria) if any(isinstance(x,bytes) and not x.isascii() for x in criteria) else client.uid("SEARCH",None,*criteria))[0].split()
            # Return recent message headers, not message bodies.
            results=[]
            for n in reversed(ids[-min(int(args.get("limit",20)),50):]):
                rows=checked(client.uid("FETCH",n.decode(),"(BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)] FLAGS)"))
                raw=next((x[1] for x in rows if isinstance(x,tuple)),b"")
                m=email.message_from_bytes(raw,policy=policy.default)
                results.append({"uid":n.decode(),"from":str(m.get("From",""))[:1000],"subject":str(m.get("Subject",""))[:1000],"date":str(m.get("Date",""))})
            return {"total":len(ids),"messages":results}
        if action == "mark_read":
            checked(client.uid("STORE",uid(args["uid"]),"+FLAGS.SILENT" if args.get("read",True) else "-FLAGS.SILENT","(\\Seen)"))
            return {"ok":True}
        if action == "move":
            if b"MOVE" not in client.capabilities and "MOVE" not in client.capabilities: raise ValueError("Le serveur ne supporte pas IMAP MOVE.")
            checked(client.uid("MOVE",uid(args["uid"]),quote(args["destination"])))
            return {"ok":True}
        m=message(client,args["uid"])
        attachments=list(m.iter_attachments())
        if action == "attachment":
            index=args["index"]
            if not isinstance(index,int) or index<0 or index>=len(attachments): raise ValueError("Pièce jointe introuvable.")
            part=attachments[index];data=part.get_payload(decode=True)
            if not isinstance(data,bytes) or len(data)>MAX: raise ValueError("Pièce jointe non lisible ou trop volumineuse.")
            (BASE/"download").write_bytes(data)
            return {"filename":part.get_filename() or "attachment.bin","size":len(data)}
        if action == "read":
            part=m.get_body(preferencelist=("plain","html"))
            body=part.get_content() if part else ""
            return {"from":str(m.get("From","")),"to":str(m.get("To","")),"subject":str(m.get("Subject","")),"date":str(m.get("Date","")),"body":str(body)[:40000],"attachments":[{"index":i,"name":p.get_filename() or "attachment.bin","type":p.get_content_type()} for i,p in enumerate(attachments)]}
        raise ValueError("Opération inconnue.")

if __name__ == "__main__":
    try:
        payload=json.loads((BASE/"request.json").read_text())
        print(json.dumps({"data":main(payload["config"],payload["action"],payload.get("args",{}))},ensure_ascii=False))
    except (ValueError, KeyError, imaplib.IMAP4.error, smtplib.SMTPException, OSError) as exc:
        # Authentication/server errors can contain credentials. Never echo raw protocol errors.
        print(json.dumps({"error":str(exc)[:300] if type(exc) is ValueError else "Échec de connexion ou opération refusée par le serveur de messagerie."},ensure_ascii=False))
