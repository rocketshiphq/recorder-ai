"""Gmail rewrites RFC Message-ID on draft creation: recover by exact X marker."""
import base64
from copy import deepcopy
from email import policy
from email.parser import BytesParser
import hashlib
import types
import unittest
from unittest.mock import Mock, patch

from app import create_app, DeliveryError
from providers import CanonicalProviders
import test_orchestration as orchestration


class Request:
    def __init__(self, callback): self.callback=callback
    def execute(self): return self.callback()


class Gmail:
    def __init__(self):
        self.records={}; self.draft_records={}; self.creates=0; self.sends=0
        self.fail_create=False; self.fail_send=False; self.queries=[]; self.fail_later_page=False
    def users(self): return self
    def messages(self): return MessageAPI(self)
    def drafts(self): return DraftAPI(self)
    def page(self, items, token):
        index=int(token or 0)
        if self.fail_later_page and index: raise RuntimeError('later provider page failed')
        return items[index:index+1], str(index+1) if index+1<len(items) else None


class MessageAPI:
    def __init__(self,gmail): self.gmail=gmail
    def list(self,**kwargs):
        def execute():
            self.gmail.queries.append(kwargs['q'])
            # The observed Gmail behavior: original RFC Message-ID search misses.
            if 'rfc822msgid:' in kwargs['q']: return {'messages':[]}
            items,token=self.gmail.page([{'id':key} for key in self.gmail.records],kwargs.get('pageToken'))
            return {'messages':items,'nextPageToken':token}
        return Request(execute)
    def get(self,**kwargs):
        def execute():
            message=deepcopy(self.gmail.records[kwargs['id']])
            message['id']=kwargs['id']
            return message
        return Request(execute)


class DraftAPI:
    def __init__(self,gmail): self.gmail=gmail
    def create(self,**kwargs):
        def execute():
            self.gmail.creates+=1
            message=BytesParser(policy=policy.default).parsebytes(base64.urlsafe_b64decode(kwargs['body']['message']['raw']))
            draft_id='draft-'+str(self.gmail.creates); message_id='draft-message-'+str(self.gmail.creates)
            # Both long/short user-supplied RFC IDs are replaced by Gmail.
            headers=[{'name':key,'value':str(value)} for key,value in message.items() if key.lower()!='message-id']
            headers.append({'name':'Message-ID','value':'<gmail-generated-draft@mail.gmail.com>'})
            self.gmail.records[message_id]={'id':message_id,'labelIds':['DRAFT'],'payload':{'headers':headers}}
            self.gmail.draft_records[draft_id]=message_id
            if self.gmail.fail_create:
                self.gmail.fail_create=False
                raise TimeoutError('draft accepted, response lost')
            return {'id':draft_id,'message':{'id':message_id}}
        return Request(execute)
    def list(self,**kwargs):
        def execute():
            items,token=self.gmail.page([{'id':key,'message':{'id':value}} for key,value in self.gmail.draft_records.items()],kwargs.get('pageToken'))
            return {'drafts':items,'nextPageToken':token}
        return Request(execute)
    def send(self,**kwargs):
        def execute():
            self.gmail.sends+=1
            old_id=self.gmail.draft_records.pop(kwargs['body']['id'])
            message=self.gmail.records.pop(old_id)
            sent_id='sent-message-'+str(self.gmail.sends)
            message.update(id=sent_id,labelIds=['SENT'],threadId='thread')
            for header in message['payload']['headers']:
                if header['name'].lower()=='message-id': header['value']='<gmail-generated-sent@mail.gmail.com>'
            self.gmail.records[sent_id]=message
            if self.gmail.fail_send:
                self.gmail.fail_send=False
                raise TimeoutError('send accepted, response lost')
            return {'id':sent_id,'threadId':'thread'}
        return Request(execute)


class GmailReconciliationTests(unittest.TestCase):
    post=orchestration.OrchestrationTests.post
    def setUp(self):
        orchestration.OrchestrationTests.setUp(self)
        self.gmail=Gmail()
        self.adapter=CanonicalProviders.__new__(CanonicalProviders)
        self.adapter.gmail=self.gmail
        self.adapter.canonical=types.SimpleNamespace(CALENDAR_EMAIL='owner@northwind.example',_delivery_message_id=lambda key:'meeting-notes-'+hashlib.sha256(key.encode()).hexdigest()+'@northwind.example')
        for method in ('find_email','create_draft','send_draft','message_id'):
            setattr(self.providers,method,getattr(self.adapter,method))
    def marker_record(self,key,label='SENT'):
        return {'id':'candidate','labelIds':[label],'payload':{'headers':[{'name':'X-Reel-Delivery-ID','value':key},{'name':'Message-ID','value':'<rewritten@mail.gmail.com>'}]}}
    def test_lost_create_recovers_marker_despite_rewritten_rfc_id(self):
        self.gmail.fail_create=True
        self.assertEqual(self.post().status_code,503)
        self.now+=90*24*60*60
        result=self.post()
        self.assertEqual(result.status_code,200,result.json)
        self.assertEqual((self.gmail.creates,self.gmail.sends),(1,1))
        self.assertTrue(all('after:880' in q for q in self.gmail.queries))
        self.assertTrue(all('rfc822msgid:' not in q for q in self.gmail.queries))
    def test_lost_send_recovers_marker_and_never_resends_deleted_draft(self):
        self.gmail.fail_send=True
        self.assertEqual(self.post().status_code,503)
        self.now+=61
        result=self.post()
        self.assertEqual(result.status_code,200,result.json)
        self.assertEqual((self.gmail.creates,self.gmail.sends),(1,1))
    def test_peer_recap_uses_dedicated_sender_and_exact_recipients(self):
        self.event['attendees'] = [{'email': 'peer@northwind.example'}]
        self.adapter._configured_recap_sender = 'recaps@northwind.example'
        self.providers.recap_sender = self.adapter.recap_sender
        slack = Mock()
        slack.resolve_dm.side_effect = {
            'owner@northwind.example': 'DOWNER', 'peer@northwind.example': 'DPEER',
        }.__getitem__
        slack.post_dm.return_value = '1000.001'
        self.client = create_app(
            lambda token: self.claims, lambda email: orchestration.Service([self.event]),
            store=self.store, calendar_store=self.calendar_store, providers=self.providers,
            clock=lambda: self.now, slack=slack).test_client()
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': 'admin@northwind.example'}):
            result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['route'], 'reel')
        self.assertEqual(result.json['slack'], {'sent': 2})
        self.assertEqual(self.providers.creates, 0)
        self.assertEqual([call.args[0] for call in slack.post_dm.call_args_list], ['DOWNER', 'DPEER'])
        sent, = self.gmail.records.values()
        headers = {header['name']: header['value'] for header in sent['payload']['headers']}
        self.assertEqual(headers['From'], self.adapter.recap_sender)
        self.assertEqual(headers['To'], 'owner@northwind.example, peer@northwind.example')
        self.assertTrue(all(f'from:{self.adapter.recap_sender} ' in query for query in self.gmail.queries))
        state, = [state for key, (state, _) in self.store.items.items() if key.startswith('occurrence/')]
        self.assertEqual(state['email_sender'], self.adapter.recap_sender)
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual(self.gmail.sends, 1)
        self.assertEqual(slack.post_dm.call_count, 2)

    def test_switch_holds_old_mailbox_draft_after_lost_create(self):
        self.gmail.fail_create = True
        self.assertEqual(self.post().status_code, 503)
        queries_before_switch = self.gmail.queries[:]
        self.adapter._configured_recap_sender = 'recaps@northwind.example'
        self.providers.recap_sender = self.adapter.recap_sender
        self.providers.legacy_recap_sender = self.adapter.legacy_recap_sender
        self.now += 61
        result = self.post()
        self.assertEqual(result.status_code, 503, result.json)
        self.assertEqual(self.gmail.queries, queries_before_switch)
        self.assertEqual((self.gmail.creates, self.gmail.sends), (1, 0))

    def test_rollback_does_not_repeat_a_send_from_the_dedicated_mailbox(self):
        self.adapter._configured_recap_sender = 'recaps@northwind.example'
        self.providers.recap_sender = self.adapter.recap_sender
        self.gmail.fail_send = True
        self.assertEqual(self.post().status_code, 503)
        self.adapter._configured_recap_sender = ''
        self.providers.recap_sender = self.adapter.recap_sender
        self.now += 61
        self.assertEqual(self.post().status_code, 503)
        self.assertEqual((self.gmail.creates, self.gmail.sends), (1, 1))

    def test_paginated_candidates_require_exact_marker(self):
        self.gmail.records={'wrong':self.marker_record('other-key'),'right':self.marker_record('wanted')}
        found=self.adapter.find_email('wanted',since=1000)
        self.assertEqual(found['provider_message_id'],'right')
        self.assertEqual(found['rfc_message_id'],'<rewritten@mail.gmail.com>')
    def test_multiple_exact_marker_messages_fail_closed(self):
        self.gmail.records={'one':self.marker_record('wanted'),'two':self.marker_record('wanted')}
        with self.assertRaises(DeliveryError): self.adapter.find_email('wanted',since=1000)
    def test_later_candidate_page_failure_cannot_confirm_partial_match(self):
        self.gmail.records={'one':self.marker_record('wanted'),'two':self.marker_record('other')}
        self.gmail.fail_later_page=True
        with self.assertRaises(Exception): self.adapter.find_email('wanted',since=1000)
    def test_draft_lookup_requires_complete_unique_stable_mapping(self):
        self.gmail.records={'wanted':self.marker_record('key','DRAFT')}
        self.gmail.draft_records={'unrelated':'other-message','stable':'wanted'}
        self.assertEqual(self.adapter.find_email('key',since=1000)['provider_draft_id'],'stable')
        self.gmail.draft_records['duplicate']='wanted'
        with self.assertRaises(DeliveryError): self.adapter.find_email('key',since=1000)

    def test_malformed_candidate_metadata_never_counts_as_absence(self):
        malformed=[{}, {'labelIds':None}, {'labelIds':['SENT']},
            {'labelIds':['SENT'],'payload':{'headers':None}},
            {'labelIds':['SENT'],'payload':{'headers':[{'name':'X-Reel-Delivery-ID'}]}},
            {'labelIds':['SENT','DRAFT'],'payload':{'headers':[]}}]
        for message in malformed:
            with self.subTest(message=message):
                self.gmail.records={'malformed':message}
                with self.assertRaises(DeliveryError): self.adapter.find_email('key',since=1000)
    def test_missing_draft_mapping_is_pending_instead_of_absence(self):
        self.gmail.records={'wanted':self.marker_record('key','DRAFT')}
        with self.assertRaises(DeliveryError): self.adapter.find_email('key',since=1000)
    def test_later_draft_page_failure_cannot_return_partial_mapping(self):
        self.gmail.records={'wanted':self.marker_record('key','DRAFT')}
        self.gmail.draft_records={'stable':'wanted','later':'different'}
        self.gmail.fail_later_page=True
        with self.assertRaises(Exception): self.adapter.find_email('key',since=1000)

    def test_external_invitees_receive_the_same_private_summary_bcc_through_gmail(self):
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        headers = {h['name']: h['value'] for h in self.gmail.records['sent-message-1']['payload']['headers']}
        self.assertEqual(headers['To'], 'owner@northwind.example')
        self.assertEqual(headers['Bcc'], 'external@example.com, nonattendee@northwind.example, x@northwind.example.evil')
        self.assertNotIn('external@example.com', result.json['recipients'])
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual((self.gmail.creates, self.gmail.sends), (1, 1))
