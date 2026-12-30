import copy
import os
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from app import create_app, deliver, DeliveryError, ProviderPending, verify_firebase, digest_key
from providers import choose_route
from test_delivery import CalendarSelections, ORG_CONFIG, Service

class Store:
    def __init__(self): self.items = {}
    def load(self, key):
        state, generation = self.items.get(key, (None, 0))
        return copy.deepcopy(state), generation
    def cas(self, key, state, generation):
        from google.api_core.exceptions import PreconditionFailed
        if self.items.get(key, (None, 0))[1] != generation: raise PreconditionFailed('race')
        self.items[key] = (copy.deepcopy(state), generation + 1)
        return generation + 1

class Providers:
    def __init__(self):
        self.pages = {}; self.sent = {}; self.drafts = {}; self.creates = 0; self.sends = 0
        self.fail = None; self.route_value = {'kind':'private'}; self.guard = lambda: None
    def context(self, guard):
        from contextlib import nullcontext
        self.guard = guard
        return nullcontext()
    def find_notion(self, meeting_id): return self.pages.get(meeting_id)
    def create_notion(self, meeting_id, payload, attendees, transcript):
        self.guard(); self.creates += 1
        if self.fail == 'notion': raise RuntimeError('offline')
        self.pages[meeting_id] = {'page_id':'page', 'url':'https://notion.so/page'}
        if self.fail == 'lost_notion': self.fail = None; raise TimeoutError('accepted')
        return self.pages[meeting_id]
    def verify_notion(self, page, meeting_id, transcript):
        if self.fail == 'readback': raise DeliveryError('Transcript mismatch')
    def choose_route(self, title, attendees, manual): return self.route_value
    def apply_route(self, page, route, meeting_id, payload, attendees):
        self.guard()
        if self.fail == 'route': raise RuntimeError('route failed')
    def find_email(self, key, *, since=None): return self.sent.get(key) or self.drafts.get(key)
    def message_id(self, key): return key + '@northwind.example'
    def create_draft(self, key, message):
        self.guard(); self.drafts[key] = {'state':'draft','provider_draft_id':'draft'}
        return 'draft'
    def send_draft(self, key, draft_id):
        self.guard(); self.sends += 1
        self.sent[key] = {'state':'sent','provider_message_id':'sent'}
        if self.fail == 'lost_email': self.fail = None; raise TimeoutError('accepted')
        return self.sent[key]

class OrchestrationTests(unittest.TestCase):
    def setUp(self):
        configuration = patch.dict('os.environ', ORG_CONFIG)
        configuration.start()
        self.addCleanup(configuration.stop)
        self.store = Store(); self.providers = Providers(); self.now = 1000
        self.event = {'id':'event', 'iCalUID':'uid','start':{'dateTime':'2026-11-10T10:00:00Z'}, 'summary':'Authoritative title', 'attendees':[{'email':'nonattendee@northwind.example','responseStatus':'declined'},{'email':'external@example.com'},{'email':'x@northwind.example.evil'}], 'organizer':{'email':'owner@northwind.example'}}
        self.payload = {'id':'ee5ecec6-e403-4163-8f95-b503e3648c40','title':'Test','started_at':'2026-11-10T10:00:00Z','attendees':['forged@northwind.example'],'summary':'Notes','segments':[{'start':0,'end':1,'text':'Full transcript'}], 'calendar':{'event_id':'event','ical_uid':'uid','occurrence_start':'2026-11-10T10:00:00Z'}}
        self.claims = {'iss':'https://securetoken.google.com/demo-reel','aud':'demo-reel','sub':'uid','email':'owner@northwind.example','email_verified':True}
        self.calendar_store = CalendarSelections()
        for name in ('owner', 'nonattendee', 'reader', 'uninvited', 'late', 'third'):
            self.calendar_store.select(f'{name}@northwind.example')
        self.client = create_app(lambda token:self.claims, lambda email:Service([self.event]), store=self.store,
                                 calendar_store=self.calendar_store, providers=self.providers, clock=lambda:self.now).test_client()
    def post(self, payload=None): return self.client.post('/delivery/complete', json=payload or self.payload, headers={'Authorization':'Bearer x'})
    def test_authoritative_recipients_and_receipt(self):
        result = self.post(); self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(result.json['recipients'], ['nonattendee@northwind.example','owner@northwind.example'])
        self.assertEqual(set(result.json), {'verified','page_id','url','recipients','email_status','route','suppressed_duplicate','notes_url'})
    def test_people_added_after_recording_started_get_nothing(self):
        self.event['attendees'].append({'email':'late@northwind.example','responseStatus':'accepted'})
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        receipt = deliver(*args, calendar_selection=lambda: ('primary',),
                          invited=['owner@northwind.example', 'nonattendee@northwind.example'])
        self.assertEqual(receipt['recipients'], ['nonattendee@northwind.example', 'owner@northwind.example'])

    def test_unlisted_owner_meetings_are_not_filed_in_notion(self):
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': 'someone-else@northwind.example'}):
            args = (self.payload, self.claims['email'], self.store, self.providers,
                    lambda owner: Service([self.event]), lambda: self.now)
            receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual(self.providers.creates, 0)
        self.assertEqual(receipt['url'], '')
        self.assertEqual(self.providers.sends, 1)  # the recap email still goes to the invitees
        self.assertEqual(receipt['recipients'], ['nonattendee@northwind.example', 'owner@northwind.example'])

    def test_notion_filing_is_off_without_explicit_owner_allowlist(self):
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': ''}):
            receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        meeting_id = 'reel_' + digest_key('calendar', 'uid', '2026-11-10T10:00:00Z')
        note, _ = self.store.load('notes/' + meeting_id)
        self.assertEqual((self.providers.creates, self.providers.sends), (0, 1))
        self.assertEqual((receipt['url'], receipt['route']), ('', 'reel'))
        self.assertTrue(receipt['notes_url'].startswith('https://library.northwind.example/reel#meetings/'))
        self.assertIsNotNone(note)  # The private Reel library still receives the notes.

    def test_private_archive_mode_bypasses_1on1_client_and_followup_routing(self):
        one_on_one = self.providers.one_on_one_route = Mock(return_value={'kind': 'one_on_one', 'data_source_id': 'member-db'})
        self.providers.one_on_one_filed = Mock(return_value=False)
        choose_calendar = self.providers.choose_calendar_route = Mock(return_value={'kind': 'client', 'data_source_id': 'client-db'})
        self.providers.apply_route = Mock()
        self.providers.submit_followups = Mock(return_value=True)
        with patch.dict('os.environ', {'NOTION_PRIVATE_ARCHIVE_ONLY': 'true',
                                       'NOTION_DELIVERY_OWNERS': 'owner@northwind.example'}):
            result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual((result.json['route'], result.json['email_status']), ('private', 'confirmed'))
        self.assertEqual(self.providers.creates, 1)
        self.assertEqual(self.providers.sends, 1)
        one_on_one.assert_not_called()
        choose_calendar.assert_not_called()
        self.providers.apply_route.assert_not_called()
        self.providers.submit_followups.assert_not_called()

    def test_private_pair_with_hidden_or_unnamed_guests_uses_default_archive(self):
        import json
        self.event['attendees'] = [{'email': 'reader@northwind.example'}]
        route = {'owner@northwind.example|reader@northwind.example': '00000000-0000-4000-8000-000000000001'}
        self.providers.find_notion = Mock(wraps=self.providers.find_notion)
        with patch.dict('os.environ', {'NOTION_PRIVATE_ARCHIVE_ONLY': 'true', 'REEL_DELIVERY_PROVIDER': 'canonical',
                                       'NOTION_PRIVATE_1ON1_ROUTES': json.dumps(route)}):
            for hidden in (True, False):
                self.store.items.clear()
                self.event['guestsCanSeeOtherGuests'] = not hidden
                self.event['attendees'][0]['additionalGuests'] = int(not hidden)
                response = self.post()
                self.assertEqual(response.status_code, 200, response.json)
                self.assertEqual(self.providers.find_notion.call_args.kwargs, {})
                self.providers.find_notion.reset_mock()

    def test_private_one_on_one_pins_destination_across_lost_create_response(self):
        import json
        self.event['attendees'] = [{'email': 'reader@northwind.example'}]
        database = '00000000-0000-4000-8000-000000000001'
        route = {'owner@northwind.example|reader@northwind.example': database}
        find, create = self.providers.find_notion, self.providers.create_notion
        self.providers.find_notion = Mock(side_effect=lambda mid, database_id: find(mid))
        self.providers.prepare_notion = Mock(side_effect=lambda *args, database_id: lambda: create(*args))
        self.providers.verify_notion_with_notes_url = Mock(return_value=None)
        self.providers.fail = 'lost_notion'
        with patch.dict('os.environ', {'NOTION_PRIVATE_ARCHIVE_ONLY': 'true', 'REEL_DELIVERY_PROVIDER': 'canonical',
                                       'NOTION_PRIVATE_1ON1_ROUTES': json.dumps(route)}):
            self.assertNotEqual(self.post().status_code, 200)
            result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual((self.providers.creates, self.providers.sends), (1, 1))
        for operation in (self.providers.find_notion, self.providers.prepare_notion, self.providers.verify_notion_with_notes_url):
            self.assertTrue(operation.called)
            self.assertTrue(all(call.kwargs == {'database_id': database} for call in operation.call_args_list))

    def test_retry_does_not_resume_stale_notion_filing_or_client_route(self):
        from app import canonical_occurrence
        identity = ('calendar', *canonical_occurrence(self.event))
        key = 'occurrence/' + digest_key(*identity)
        recording_key = digest_key(self.claims['email'], self.payload['id'])
        old_page = {'page_id': 'old-page', 'url': 'https://notion.so/old-page'}
        self.store.cas(key, {
            'recording_key': recording_key, 'notion_filing': True, 'notion': old_page,
            'notion_create_uncertain': True, 'route': {'kind': 'client'},
            'route_verified': False, 'route_retry_after': 0,
        }, 0)
        apply_route = self.providers.apply_route = Mock()
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': ''}):
            receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        final, _ = self.store.load(key)
        meeting_id = 'reel_' + digest_key(*identity)
        self.assertEqual((self.providers.creates, self.providers.sends), (0, 1))
        self.assertEqual((receipt['url'], receipt['route']), ('', 'reel'))
        self.assertEqual(final['notion'], old_page)  # Preserve the old page without using or deleting it.
        self.assertEqual(final['route'], {'kind': 'reel'})
        apply_route.assert_not_called()
        self.assertIsNotNone(self.store.load('notes/' + meeting_id)[0])

    def test_explicit_no_filing_receipt_stays_off_if_allowlist_returns(self):
        from app import canonical_occurrence
        identity = ('calendar', *canonical_occurrence(self.event))
        key = 'occurrence/' + digest_key(*identity)
        recording_key = digest_key(self.claims['email'], self.payload['id'])
        self.store.cas(key, {
            'recording_key': recording_key, 'notion_filing': False,
            'route': {'kind': 'client'}, 'route_verified': False,
        }, 0)
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': 'owner@northwind.example'}):
            receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual((self.providers.creates, self.providers.sends), (0, 1))
        self.assertEqual((receipt['url'], receipt['route']), ('', 'reel'))

    def test_internal_one_to_one_delivers_without_notion(self):
        self.event['attendees'] = [{'email':'owner@northwind.example','responseStatus':'accepted'},
                                   {'email':'avery@northwind.example','responseStatus':'accepted'}]
        self.providers.apply_route = Mock(side_effect=AssertionError('no Notion page to route'))
        with patch.dict('os.environ', {'NOTION_DELIVERY_OWNERS': 'someone-else@northwind.example'}):
            args = (self.payload, self.claims['email'], self.store, self.providers,
                    lambda owner: Service([self.event]), lambda: self.now)
            receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual(receipt['recipients'], ['avery@northwind.example', 'owner@northwind.example'])
        self.assertEqual((self.providers.creates, self.providers.sends), (0, 1))

    def _one_on_one(self, filed):
        self.event['attendees'] = [{'email':'owner@northwind.example','responseStatus':'accepted'},
                                   {'email':'avery@northwind.example','responseStatus':'accepted'}]
        route = {'kind':'one_on_one', 'data_source_id':'avery-1on1'}
        self.providers.one_on_one_route = Mock(return_value=route)
        self.providers.one_on_one_filed = Mock(return_value=filed)
        self.providers.apply_route = Mock()
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        return route, args

    def test_one_to_one_is_filed_in_the_teammates_own_database(self):
        route, args = self._one_on_one(filed=False)
        receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual((receipt['route'], self.providers.creates, self.providers.sends), ('one_on_one', 1, 1))
        self.assertEqual(self.providers.apply_route.call_args.args[1], route)
        self.providers.one_on_one_route.assert_called_once_with(
            'Authoritative title', ['avery@northwind.example', 'owner@northwind.example'])
        self.assertEqual(deliver(*args, calendar_selection=lambda: ('primary',))['route'], 'one_on_one')
        self.assertEqual((self.providers.creates, self.providers.sends), (1, 1))

    def test_one_to_one_already_filed_by_another_notetaker_skips_notion(self):
        _, args = self._one_on_one(filed=True)
        receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual((receipt['url'], self.providers.creates, self.providers.sends), ('', 0, 1))
        self.assertEqual(receipt['recipients'], ['avery@northwind.example', 'owner@northwind.example'])
        self.providers.apply_route.assert_not_called()

    def test_one_to_one_without_a_teammate_database_stays_private(self):
        _, args = self._one_on_one(filed=False)
        self.providers.one_on_one_route.return_value = None
        receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual((receipt['route'], self.providers.creates), ('private', 1))
        self.providers.one_on_one_filed.assert_not_called()

    def test_calendar_followup_retries_without_repeating_gmail_or_acceptance(self):
        self.event.update(recurringEventId='series', originalStartTime={'dateTime':'2026-11-10T11:00:00+01:00'})
        choose = self.providers.choose_calendar_route = Mock(return_value={'kind':'client'})
        submit = self.providers.submit_followups = Mock(side_effect=[False, True])
        action_items = [{'owner':'Sam', 'task':' Send recap materials ', 'due':''}, {'task':'   '}]
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        with self.assertRaisesRegex(ProviderPending, 'Follow-up handoff is unconfirmed'):
            deliver(*args, followup_items=action_items, calendar_selection=lambda: ('primary',))
        self.assertEqual(self.providers.sends, 1)
        self.event['recurringEventId'] = 'edited-series'
        receipt = deliver(*args, calendar_selection=lambda: ('primary',))
        self.assertEqual(receipt, deliver(*args, followup_items=action_items, calendar_selection=lambda: ('primary',)))
        self.assertEqual(self.providers.sends, 1)
        self.assertEqual(submit.call_count, 2)
        self.assertEqual(submit.call_args_list[0], submit.call_args_list[1])
        handoff = submit.call_args.kwargs
        self.assertEqual(handoff['action_items'], ['Send recap materials'])
        self.assertEqual(handoff['owner'], self.claims['email'])
        self.assertEqual(handoff['meeting_id'], next(iter(self.providers.pages)))
        self.assertEqual(handoff['notion_page_id'], 'page')
        self.assertEqual(handoff['notion_url'], 'https://notion.so/page')
        self.assertIn('Full transcript', handoff['transcript'])
        self.assertEqual(handoff['calendar_context'], {
            'event_id':'event', 'series_id':'series', 'ical_uid':'uid', 'original_start':'2026-11-10T10:00:00Z'})
        attendees = sorted([self.claims['email'], *(attendee['email'] for attendee in self.event['attendees'])])
        choose.assert_called_once_with(self.event['summary'], attendees, handoff['calendar_context'])

    def test_http_payload_cannot_supply_followup_actions(self):
        self.providers.submit_followups = Mock()
        self.assertEqual(self.post({**self.payload, 'followup_items':[{'task':'Fake task'}]}).status_code, 422)
        self.providers.submit_followups.assert_not_called()

    def test_two_internal_invitees_skip_optional_calendar_hooks(self):
        self.event['attendees'] = self.event['attendees'][:1]
        choose = self.providers.choose_calendar_route = Mock(return_value={'kind':'client'})
        submit = self.providers.submit_followups = Mock(return_value=True)
        receipt = deliver(self.payload, self.claims['email'], self.store, self.providers,
                          lambda owner: Service([self.event]), lambda: self.now,
                          followup_items=[{'task':'Share the decision'}], calendar_selection=lambda: ('primary',))
        self.assertEqual(receipt['route'], 'private')
        choose.assert_not_called()
        submit.assert_not_called()

    def test_manual_is_owner_only_private(self):
        self.payload['calendar'] = None
        result = self.post(); self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(result.json['recipients'], ['owner@northwind.example']); self.assertEqual(result.json['route'],'private')
    def test_unselected_calendar_cannot_route_or_send_notes(self):
        service = Service([])
        service.event_api.get = Mock()
        service.event_api.list = Mock()
        self.client = create_app(lambda _: self.claims, lambda _: service, store=self.store,
                                 calendar_store=self.calendar_store, providers=self.providers).test_client()
        self.payload['calendar']['calendar_id'] = 'shared'
        result = self.post()
        self.assertEqual((result.status_code, result.json['code']), (403, 'calendar_selection_required'))
        service.event_api.get.assert_not_called()
        service.event_api.list.assert_not_called()
        self.assertEqual(self.providers.creates, 0)
        self.assertEqual(self.providers.sends, 0)

    def test_disabling_scope_during_lookup_stops_delivery_and_keeps_manual_available(self):
        service = Service([self.event])
        original = service.event_api.get
        def revoke(**args):
            self.calendar_store.select(self.claims['email'], enabled=False)
            return original(**args)
        service.event_api.get = revoke
        factory = Mock(return_value=service)
        self.client = create_app(lambda _: self.claims, factory, store=self.store, calendar_store=self.calendar_store,
                                 providers=self.providers, clock=lambda: self.now).test_client()
        self.assertEqual(self.post().status_code, 409)
        self.assertEqual(self.providers.sends, 0)
        result = self.post()
        self.assertEqual((result.status_code, result.json['code']), (403, 'calendar_selection_required'))
        factory.assert_called_once_with(self.claims['email'])
        result = self.post({**self.payload, 'calendar': None})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json['recipients'], [self.claims['email']])
    def test_shared_calendar_reader_cannot_trigger_delivery(self):
        self.claims['email'] = 'reader@northwind.example'
        result = self.post()
        self.assertEqual(result.status_code,403,result.json)
        self.assertEqual(self.providers.creates,0)
        self.assertEqual(self.providers.sends,0)
        self.assertEqual(self.store.items,{})
    def test_failure_or_readback_or_route_blocks_email(self):
        for failure in ['notion','readback','route']:
            with self.subTest(failure=failure):
                self.setUp(); self.providers.fail = failure
                self.assertNotEqual(self.post().status_code,200); self.assertEqual(self.providers.sends,0)
    def test_cross_owner_capture_replay_and_changed_recording_conflict(self):
        first = self.post(); self.assertEqual(first.status_code,200,first.json)
        changed = {**self.payload,'summary':'changed'}
        self.assertEqual(self.post(changed).status_code,409)
        self.claims['email'] = 'nonattendee@northwind.example'
        second = self.post({**self.payload,'id':'8683e027-f581-40cb-b7c9-7be1c64d2320','summary':'other device'})
        self.assertEqual(second.status_code,200,second.json); self.assertTrue(second.json['suppressed_duplicate'])
        self.assertEqual(self.providers.creates,1); self.assertEqual(self.providers.sends,1)
    def test_lost_notion_response_reconciles_existing_page(self):
        self.providers.fail = 'lost_notion'
        self.assertNotEqual(self.post().status_code,200)
        self.now += 61
        result = self.post(); self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(self.providers.creates,1); self.assertEqual(self.providers.sends,1)
    def test_lost_email_response_reconciles_sent_message(self):
        self.providers.fail = 'lost_email'
        self.post(); self.now += 61
        result = self.post(); self.assertEqual(result.status_code,200,result.json)
        self.assertEqual(self.providers.creates,1); self.assertEqual(self.providers.sends,1)
    def test_expired_worker_cannot_send(self):
        original = self.providers.verify_notion
        def expire(*args): original(*args); self.now += 700
        self.providers.verify_notion = expire
        self.assertNotEqual(self.post().status_code,200); self.assertEqual(self.providers.sends,0)
    def test_unknown_notion_result_waits_before_retry_create(self):
        self.providers.fail = 'notion'
        self.post(); self.providers.fail = None
        self.assertEqual(self.post().status_code,409); self.assertEqual(self.providers.creates,1)

class RecoveryEdgeTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post
    def test_lost_notion_receipt_write_reconciles_without_recreate(self):
        original=self.store.cas
        fail_once=[True]
        def cas(key,state,generation):
            if state.get('notion') and fail_once[0]:
                fail_once[0]=False
                raise RuntimeError('receipt response lost')
            return original(key,state,generation)
        self.store.cas=cas
        self.assertEqual(self.post().status_code,503)
        self.now+=61
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.creates,1)
    def test_settlement_timer_measured_after_long_provider_failure(self):
        def slow(*args):
            self.providers.creates += 1
            self.now += 75
            raise TimeoutError('late unknown acceptance')
        self.providers.create_notion=slow
        self.assertEqual(self.post().status_code,503)
        self.assertEqual(self.post().status_code,409)
        self.assertEqual(self.providers.creates,1)
    def test_stale_worker_cannot_checkpoint_or_send_after_takeover(self):
        original=self.providers.verify_notion
        def take_over(*args):
            original(*args)
            for key,(state,generation) in list(self.store.items.items()):
                if key.startswith('occurrence/'):
                    state['lease_token']='replacement-worker'
                    self.store.items[key]=(state,generation+1)
        self.providers.verify_notion=take_over
        self.assertEqual(self.post().status_code,409)
        self.assertEqual(self.providers.sends,0)
    def test_lost_draft_response_reuses_provider_draft(self):
        original=self.providers.create_draft
        def lose(*args):
            original(*args)
            raise TimeoutError('draft accepted')
        self.providers.create_draft=lose
        self.assertEqual(self.post().status_code,503)
        self.providers.create_draft=MockReject()
        self.now+=61
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.sends,1)
    def test_accessible_shared_calendar_does_not_authorize_an_uninvited_caller(self):
        self.claims['email']='uninvited@northwind.example'
        result=self.post()
        self.assertEqual(result.status_code,403)
        self.assertEqual(self.providers.creates,0)
        self.assertEqual(self.providers.sends,0)
    def test_expired_caller_token_stops_provider_writes(self):
        self.claims['exp']=self.now + 20
        self.assertEqual(self.post().status_code,409)
        self.assertEqual(self.providers.creates,0)


class SlackRecapTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post

    def enable_slack(self):
        self.slack = Mock()
        self.slack.resolve_dm.side_effect = lambda email: {
            'owner@northwind.example': 'DOWNER',
            'nonattendee@northwind.example': 'DDECLINED',
            'unanswered@northwind.example': None,
        }[email]
        self.slack.post_dm.return_value = '1000.001'
        self.client = create_app(
            lambda token: self.claims, lambda email: Service([self.event]), store=self.store,
            calendar_store=self.calendar_store, providers=self.providers, clock=lambda: self.now, slack=self.slack).test_client()

    def test_one_private_dm_per_matched_reel_recipient(self):
        self.enable_slack()
        self.event['attendees'].append({'email': 'unanswered@northwind.example', 'responseStatus': 'needsAction'})
        self.payload['summary'] = 'Outcome\n**Approved** <@everyone>\n\nAction items\n• Review the draft'
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['slack'], {'sent': 2, 'unmatched': 1})
        self.assertEqual([call.args[0] for call in self.slack.resolve_dm.call_args_list], [
            'nonattendee@northwind.example', 'owner@northwind.example', 'unanswered@northwind.example'])
        posts = [call.args for call in self.slack.post_dm.call_args_list]
        self.assertEqual([channel for channel, _, _ in posts], ['DDECLINED', 'DOWNER'])
        self.assertNotEqual(posts[0][2], posts[1][2])
        message = posts[0][1]
        self.assertIn('Approved', str(message))
        self.assertIn('Review the draft', str(message))
        self.assertIn(result.json['notes_url'], str(message))
        self.assertNotIn('**', str(message))
        self.assertNotIn('Full transcript', str(message))
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual(self.slack.post_dm.call_count, 2)
        self.assertEqual(self.providers.sends, 1)

    def test_slack_failure_does_not_repeat_or_block_email(self):
        from slack_recaps import SlackError
        self.enable_slack()
        self.slack.post_dm.side_effect = [SlackError('timeout', uncertain=True), '1000.002']
        self.slack.find_dm.return_value = None
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['slack'], {'sent': 1, 'unconfirmed': 1})
        self.slack.find_dm.assert_called_once()
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual(self.slack.post_dm.call_count, 2)
        self.assertEqual(self.providers.sends, 1)

    def test_manual_meeting_dm_uses_only_the_owner(self):
        self.enable_slack()
        self.payload['calendar'] = None
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.slack.resolve_dm.assert_called_once_with('owner@northwind.example')
        self.assertEqual(self.slack.post_dm.call_args.args[0], 'DOWNER')

    def test_short_slack_budget_preserves_confirmed_recap(self):
        self.enable_slack()
        self.claims['exp'] = self.now + 56
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['slack'], {'not_attempted': 2})
        self.slack.resolve_dm.assert_not_called()
        self.assertEqual(self.providers.sends, 1)

    def test_slack_interruption_leaves_durable_email_receipt(self):
        self.enable_slack()
        self.slack.resolve_dm.side_effect = RuntimeError('Slack adapter interrupted')
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json, self.post().json)
        self.slack.resolve_dm.assert_called_once()
        self.assertEqual(self.providers.sends, 1)

    def test_short_definitive_rate_limit_retries_once(self):
        from slack_recaps import SlackError
        self.enable_slack()
        self.payload['calendar'] = None
        self.slack.post_dm.side_effect = [SlackError('ratelimited', retry_after=1), '1000.003']
        with patch('app.time.sleep') as wait:
            result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['slack'], {'sent': 1})
        self.assertEqual(self.slack.post_dm.call_args_list[0], self.slack.post_dm.call_args_list[1])
        wait.assert_called_once_with(1)

class MockReject:
    def __call__(self,*args): raise AssertionError('must reconcile existing draft')

class DelayedIndexTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post
    def test_notion_still_unindexed_after_settlement_never_recreates(self):
        self.providers.fail='lost_notion'
        self.assertEqual(self.post().status_code,503)
        original=self.providers.find_notion
        self.providers.find_notion=lambda key:None
        for delay in (61,600,3600):
            self.now+=delay
            self.assertEqual(self.post().status_code,409)
            self.assertEqual(self.providers.creates,1)
        self.providers.find_notion=original
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.creates,1)
    def test_unknown_draft_still_unindexed_never_creates_replacement(self):
        original=self.providers.create_draft
        creates=[]
        def lose(*args):
            creates.append(1); original(*args); raise TimeoutError('accepted without response')
        self.providers.create_draft=lose
        self.assertEqual(self.post().status_code,503)
        original_find=self.providers.find_email
        self.providers.find_email=lambda key, **kwargs:None
        for delay in (61,600,3600):
            self.now+=delay
            self.assertEqual(self.post().status_code,409)
            self.assertEqual(len(creates),1)
        self.providers.find_email=original_find
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.sends,1)

class DefinitiveRejectionTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post
    def test_explicit_notion_rejection_allows_retry_without_unknown_intent(self):
        from app import ProviderRejected
        original=self.providers.create_notion
        def reject(*args): raise ProviderRejected('429 rejected')
        self.providers.create_notion=reject
        self.assertEqual(self.post().status_code,503)
        self.providers.create_notion=original
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.creates,1)
    def test_explicit_gmail_rejection_allows_retry(self):
        from app import ProviderRejected
        original=self.providers.create_draft
        def reject(*args): raise ProviderRejected('403 rejected')
        self.providers.create_draft=reject
        self.assertEqual(self.post().status_code,503)
        self.providers.create_draft=original
        self.assertEqual(self.post().status_code,200)
        self.assertEqual(self.providers.sends,1)
    def test_partial_company_source_blocks_email(self):
        from providers import load_company_pages
        from types import SimpleNamespace
        from unittest.mock import Mock
        first = Mock(status_code=200)
        first.json.return_value = {'results': [{'id': 'one', 'properties': {
            'Name': {'title': [{'plain_text': 'Sales'}]},
            'Pipedrive Org ID': {'rich_text': [{'plain_text': '42'}]},
        }}], 'has_more': True, 'next_cursor': 'later'}
        failed = Mock(status_code=500)
        canonical = SimpleNamespace(requests=SimpleNamespace(post=Mock(side_effect=[first, failed])),
                                    NOTION_API_BASE='https://api.notion.com/v1', NOTION_COMPANY_DB_ID='companies',
                                    _notion_headers=lambda: {})
        self.providers.choose_route=lambda *args:load_company_pages(canonical)
        self.assertEqual(self.post().status_code,503)
        self.assertEqual(self.providers.sends,0)

class HistoricalLegacyDeliveryTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post
    def test_delivery_months_later_resolves_legacy_hash_and_reuses_canonical_receipt(self):
        import hashlib
        self.now+=90*24*60*60
        direct_reference=self.payload['calendar']
        actual_start=self.event['start']['dateTime']
        self.payload['calendar']={'legacy_occurrence_id':hashlib.sha256(('owner@northwind.example\0event\0'+actual_start).encode()).hexdigest(),'occurrence_start':actual_start}
        first=self.post()
        self.assertEqual(first.status_code,200,first.json)
        self.payload={**self.payload,'id':'8683e027-f581-40cb-b7c9-7be1c64d2320','calendar':direct_reference}
        second=self.post()
        self.assertEqual(second.status_code,200,second.json)
        self.assertTrue(second.json['suppressed_duplicate'])
        self.assertEqual(self.providers.creates,1)
        self.assertEqual(self.providers.sends,1)

class NotionMeetingIdentityTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    post = OrchestrationTests.post
    def test_wrong_meeting_id_property_blocks_recap(self):
        import types
        from providers import CanonicalProviders
        adapter=CanonicalProviders.__new__(CanonicalProviders)
        adapter.canonical=types.SimpleNamespace(NOTION_TRANSCRIPT_CHUNK_SIZE=1900,NOTION_TRANSCRIPT_MAX_BLOCKS=50,notion_client=types.SimpleNamespace(
            get_page=lambda page_id:{'id':page_id,'properties':{'Meeting ID':{'type':'rich_text','rich_text':[{'plain_text':'different_meeting'}]}}},
            iter_blocks=lambda *args,**kwargs:[{'type':'heading_2','heading_2':{'rich_text':[{'plain_text':'Transcript'}]}},{'type':'paragraph','paragraph':{'rich_text':[{'plain_text':'Full transcript'}]}}]))
        self.providers.verify_notion=adapter.verify_notion
        self.assertEqual(self.post().status_code,503)
        self.assertEqual(self.providers.sends,0)

class SharedNotesTests(OrchestrationTests):
    def get(self, path):
        return self.client.get(path, headers={'Authorization':'Bearer x'})

    def sync_phone(self, **changes):
        body = dict(recording_id=self.payload['id'], revision=1, started_at=self.payload['started_at'],
                    duration_seconds=42.5, title='Phone note', summary='Notes', transcript='One\nTwo')
        return self.client.post('/delivery/meetings/self-recording', headers={'Authorization': 'Bearer x'},
                                json={**body, **changes})

    def test_phone_sync_private_retry_and_account_isolation(self):
        result = self.sync_phone()
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json, self.sync_phone(recording_id=self.payload['id'].upper()).json)
        meeting_id = result.json['meeting_id']
        self.assertRegex(meeting_id, '^reel_[0-9a-f]{64}$')
        [entry] = self.get('/delivery/meetings').json['meetings']
        self.assertEqual(entry['local_recording_ids'], [self.payload['id']])
        self.assertEqual(entry['recipients'], [self.claims['email']])
        self.assertNotIn('transcript_text', entry)
        path = '/delivery/meetings/' + meeting_id
        detail = self.get(path).json['meeting']
        self.assertEqual(detail['transcript_text'], 'One\nTwo')
        self.assertEqual(detail['workspace']['role'], 'owner')
        self.claims.update(email='other@northwind.example', sub='other')
        self.assertEqual(self.get('/delivery/meetings').json['meetings'], [])
        self.assertEqual(self.get(path).status_code, 404)
        self.assertNotEqual(self.sync_phone().json['meeting_id'], meeting_id)
        self.assertEqual((self.providers.creates, self.providers.sends), (0, 0))

    def test_phone_sync_revision_conflicts_and_web_edits(self):
        meeting_id = self.sync_phone().json['meeting_id']
        path = '/delivery/meetings/' + meeting_id
        self.client.post(path + '/summary', headers={'Authorization': 'Bearer x'}, json={'text': 'Edited online'})
        self.assertEqual(self.sync_phone(revision=2, transcript='Corrected').json['meeting_id'], meeting_id)
        self.assertEqual(self.sync_phone(revision=2, transcript='Different').status_code, 409)
        self.assertEqual(self.sync_phone().status_code, 409)
        self.assertEqual(self.get('/delivery/meetings').json['meetings'][0]['summary'], 'Edited online')
        self.assertEqual(self.get(path).json['meeting']['transcript_text'], 'Corrected')

    def test_phone_sync_index_failure_and_concurrent_newer_revision(self):
        with patch('app.update_note_index', side_effect=TimeoutError):
            self.assertEqual(self.sync_phone().status_code, 503)
        self.assertEqual(self.sync_phone().status_code, 200)
        [entry] = self.get('/delivery/meetings').json['meetings']
        original = self.store.cas

        def race(key, state, generation):
            if key.startswith('notes/') and state['revision'] == 2:
                self.assertEqual(self.sync_phone(revision=3).status_code, 200)
            return original(key, state, generation)

        with patch.object(self.store, 'cas', race):
            self.assertEqual(self.sync_phone(revision=2).status_code, 409)
        self.assertEqual(self.get('/delivery/meetings').json['meetings'], [{**entry, 'revision': 3}])

    def test_phone_sync_rejects_untrusted_fields_and_invalid_values(self):
        for changes in [dict(audio='bytes'), dict(recipients=['other@northwind.example']),
                        dict(duration_seconds=float('nan')), dict(duration_seconds=-1), dict(title=None),
                        dict(started_at='yesterday'), dict(recording_id='a'), dict(revision=True), dict(revision=0)]:
            self.assertEqual(self.sync_phone(**changes).status_code, 400, changes)
        self.assertEqual(self.client.post('/delivery/meetings/self-recording', json={}).status_code, 401)
        self.claims.update(email_verified=False)
        self.assertEqual(self.sync_phone().status_code, 401)
        self.assertFalse(self.store.items)

    def test_meeting_index_reads_notes_concurrently_and_keeps_recipient_checks(self):
        from threading import Barrier, BrokenBarrierError
        from app import _index_key, list_shared_notes
        ids = ['reel_' + c * 64 for c in 'ab']
        self.store.items[_index_key('owner@northwind.example')] = ({'meetings': {i: [] for i in ids}}, 1)
        for index, meeting_id in enumerate(ids):
            self.store.items['notes/' + meeting_id] = ({'id': meeting_id, 'recipients': ['owner@northwind.example'],
                'segments': [], 'transcript_text': '', 'started_at': f'2026-11-{index + 1:02d}T00:00:00Z'}, 1)
        original = self.store.load
        barrier = Barrier(2, timeout=2)
        def load(key):
            if key.startswith('notes/'):
                try: barrier.wait()
                except BrokenBarrierError: raise AssertionError('Note reads were serialized')
            return original(key)
        self.store.load = load
        result = list_shared_notes(self.store, 'owner@northwind.example')
        self.assertEqual([row['id'] for row in result], list(reversed(ids)))
        self.store.items['notes/' + ids[0]][0]['recipients'] = ['other@northwind.example']
        with self.assertRaises(DeliveryError):
            list_shared_notes(self.store, 'owner@northwind.example')

    def test_large_meeting_list_negotiates_compression_without_caching_content(self):
        import gzip
        import json
        from app import _index_key

        email = self.claims['email']
        meeting_id = 'reel_' + '3' * 64
        self.store.items[_index_key(email)] = ({'meetings': {meeting_id: []}}, 1)
        note = {'id': meeting_id, 'recipients': [email], 'title': 'Team call',
                'summary': 'Planning ' * 800, 'transcript_text': 'Keep private',
                'segments': [], 'started_at': '2026-11-09T00:00:00Z'}
        self.store.items['notes/' + meeting_id] = (note, 1)
        url = '/delivery/meetings'
        headers = {'Authorization': 'Bearer x', 'Origin': 'https://library.northwind.example'}
        plain = self.client.get(url, headers={**headers, 'Accept-Encoding': 'gzip;q=0'})
        self.assertEqual(plain.status_code, 200)
        self.assertNotIn('Content-Encoding', plain.headers)
        self.assertNotIn('transcript_text', plain.json['meetings'][0])
        compressed = self.client.get(url, headers={**headers, 'Accept-Encoding': 'gzip'})
        self.assertEqual(compressed.headers['Content-Encoding'], 'gzip')
        self.assertEqual(compressed.headers['Cache-Control'], 'no-store')
        self.assertIn('Origin', compressed.vary)
        self.assertIn('Accept-Encoding', compressed.vary)
        self.assertLess(len(compressed.data), len(plain.data))
        self.assertEqual(json.loads(gzip.decompress(compressed.data)), plain.json)
        note['recipients'] = ['someone-else@northwind.example']
        self.assertEqual(self.client.get(url, headers=headers).status_code, 503)

    def test_slow_note_does_not_stall_other_list_reads(self):
        from threading import Event
        from app import _index_key

        email = self.claims['email']
        ids = [f'reel_{number:064x}' for number in range(17)]
        self.store.items[_index_key(email)] = ({'meetings': {meeting_id: [] for meeting_id in ids}}, 1)
        for number, meeting_id in enumerate(ids):
            self.store.items['notes/' + meeting_id] = ({
                'id': meeting_id, 'title': f'Note {number}', 'recipients': [email],
                'segments': [], 'transcript_text': 'Private transcript',
                'started_at': f'2026-12-{number + 1:02d}T00:00:00Z',
            }, 1)
        later_read = Event()
        original = self.store.load

        def load(key):
            if key == 'notes/' + ids[0]:
                self.assertTrue(later_read.wait(timeout=3), 'A free worker should begin the next note')
            elif key == 'notes/' + ids[-1]:
                later_read.set()
            return original(key)

        self.store.load = load
        page = self.get('/delivery/meetings?limit=10')
        self.assertEqual(page.status_code, 200, page.json)
        self.assertEqual([note['id'] for note in page.json['meetings']], list(reversed(ids))[:10])
        self.assertEqual(page.json['next_cursor'], '10')
        self.assertNotIn('transcript_text', page.json['meetings'][0])

    def test_note_reads_use_one_storage_request_per_object_and_check_current_access(self):
        from urllib.parse import unquote
        from unittest.mock import PropertyMock
        from app import GCSStateStore, _index_key, workspace

        meeting_id = self.sync_phone().json['meeting_id']
        reader = 'reader@northwind.example'
        extra_key = workspace.extra_key(meeting_id)
        index_key = _index_key(reader)
        self.store.items[index_key] = ({'meetings': {meeting_id: []}}, 1)
        self.store.items[extra_key] = ({'shared_with': [reader]}, 1)
        self.claims.update(email=reader, sub='reader')
        store = GCSStateStore('test-bucket')
        self.client = create_app(lambda token: self.claims, store=store).test_client()

        def get(url, *, params, timeout):
            self.assertEqual(params, {'alt': 'media'})
            name = unquote(url.rsplit('/', 1)[1])
            state, _ = self.store.load(name.removeprefix('delivery/').removesuffix('.json'))
            response = Mock(status_code=404 if state is None else 200)
            response.json.return_value = state
            return response

        session = Mock()
        session.get.side_effect = get
        path = '/delivery/meetings/' + meeting_id
        with patch.object(GCSStateStore, 'session', new_callable=PropertyMock, return_value=session):
            listing = self.get('/delivery/meetings')
            self.assertEqual(listing.status_code, 200, listing.json)
            [entry] = listing.json['meetings']
            self.assertEqual(entry['id'], meeting_id)
            self.assertTrue(entry['shared_with_me'])
            keys = [index_key, workspace.user_key(reader), 'notes/' + meeting_id, extra_key]
            self.assertCountEqual(
                [call.args[0] for call in session.get.call_args_list],
                [store._object_url(key) for key in keys],
            )
            self.assertEqual(self.get(path).status_code, 200)

            # A stale index entry must never substitute for the current sharing grant.
            self.store.items[extra_key] = ({'link_access': 'invited'}, 2)
            self.assertEqual(self.get(path).status_code, 404)
            self.assertEqual(self.get('/delivery/meetings').status_code, 503)

    def test_authorization_snapshot_and_detail(self):
        # A declined invitee is still authorized; a forged payload attendee is not.
        self.event['attendees'].append({'email':'third@northwind.example','responseStatus':'needsAction'})
        result = self.post(); self.assertEqual(result.status_code, 200, result.json)
        note_id = result.json['notes_url'].split('/')[-1]
        for email in ('owner@northwind.example', 'nonattendee@northwind.example', 'third@northwind.example'):
            self.claims['email'] = email
            listing = self.get('/delivery/meetings')
            self.assertEqual(listing.status_code, 200, listing.json)
            self.assertEqual(len(listing.json['meetings']), 1)
            self.assertNotIn('transcript_text', listing.json['meetings'][0])
            self.assertEqual(listing.headers['Cache-Control'], 'no-store')
            detail = self.get('/delivery/meetings/' + note_id)
            self.assertEqual(detail.json['meeting']['transcript_text'], 'Full transcript')
            self.assertEqual(detail.json['meeting']['recipients'], ['nonattendee@northwind.example','owner@northwind.example','third@northwind.example'])
        self.claims['email'] = 'forged@northwind.example'
        self.assertEqual(self.get('/delivery/meetings').json['meetings'], [])
        self.assertEqual(self.get('/delivery/meetings/' + note_id).status_code, 404)

    def test_partial_labels_without_coverage_still_identify_unknown_turns(self):
        from app import format_transcript
        turns = [dict(start=0, text='First', speaker_name='Rina', speaker_source='google_meet_caption',
                      speaker_match='caption_text_match'), dict(start=1, text='Second')]
        self.assertEqual(format_transcript(turns), '[00:00:00] Rina: First\n[00:00:01] Speaker unknown: Second')

    def test_speaker_names_reach_shared_note_and_notion_without_changing_segments(self):
        meet = {'speaker_source':'google_meet_caption', 'speaker_match':'caption_text_match'}
        self.payload['segments'] = [
            {'start':0, 'end':1, 'text':'First turn', 'speaker_name':'Rina', 'speaker_roster_name':'Rina Patel', **meet,
             'speaker_attribution':'partial', 'speaker_coverage':0.5},
            {'start':1, 'end':2, 'text':'No matching caption'},
            {'start':2, 'end':3, 'text':'[00:00:02] Invalid label', 'speaker_name':'Other\nName', **meet},
            {'start':3, 'end':4, 'text':'Second platform', 'speaker_name':'Irene',
             'speaker_source':'teams_caption', 'speaker_match':'caption_text_match'},
        ]
        self.providers.create_notion = Mock(wraps=self.providers.create_notion)
        self.providers.verify_notion = Mock(wraps=self.providers.verify_notion)
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        note_id = result.json['notes_url'].split('/')[-1]
        expected = ('Speaker identification is partial. Names are platform display labels. Timings are approximate.\n\n'
                    '[00:00:00] Rina Patel: First turn\n[00:00:01] Speaker unknown: No matching caption\n'
                    '[00:00:02] Speaker unknown: Invalid label\n[00:00:03] Irene: Second platform')
        note = self.get('/delivery/meetings/' + note_id).json['meeting']
        self.assertEqual(note['transcript_text'], expected)
        self.assertEqual(note['segments'], self.payload['segments'])
        self.assertEqual(self.providers.create_notion.call_args.args[-1], expected)
        self.assertEqual(self.providers.verify_notion.call_args.args[-1], expected)
        self.assertEqual(self.post().status_code, 200)
        self.payload['segments'][0]['speaker_name'] = 'New label'
        self.assertEqual(self.post().status_code, 409)

    def test_browser_display_labels_are_not_platform_identities(self):
        self.payload['segments'] = [
            {'text': 'First', 'start': 0, 'speaker_label': 'Rin', 'label_source': 'browser_caption'},
            {'text': 'Next', 'start': 3, 'speaker_label': 'Speaker 1', 'label_source': 'audio'},
            {'text': 'Other', 'start': 7, 'speaker_label': 'Rin', 'label_source': 'audio'},
            {'text': 'Last', 'start': 9, 'speaker_label': 'Rin', 'label_source': 'edited'}]
        response = self.post()
        self.assertEqual(response.status_code, 200)
        note_id = response.json['notes_url'].split('/')[-1]
        note = self.get('/delivery/meetings/' + note_id).json['meeting']
        self.assertEqual(note['transcript_text'], '[00:00:00] Rin (browser caption): First\n'
                         '[00:00:03] Speaker 1: Next\n[00:00:07] Speaker unknown: Other\n'
                         '[00:00:09] Speaker unknown: Last')

    def test_unavailable_speaker_status_labels_each_turn_unknown(self):
        self.payload['segments'] = [
            {'start':0, 'end':1, 'text':'First turn', 'speaker_attribution':'unavailable', 'speaker_coverage':0},
            {'start':1, 'end':2, 'text':'Second turn', 'speaker_name':'Unreconciled',
             'speaker_source':'teams_caption', 'speaker_match':'caption_text_match'},
        ]
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        note_id = result.json['notes_url'].split('/')[-1]
        note = self.get('/delivery/meetings/' + note_id).json['meeting']
        self.assertEqual(note['transcript_text'], 'Speaker identification unavailable for this recording.\n\n'
                         '[00:00:00] Speaker unknown: First turn\n[00:00:01] Speaker unknown: Second turn')
        self.assertEqual(note['segments'], self.payload['segments'])

    def test_only_invalid_speaker_names_keep_unlabelled_transcript(self):
        meet = {'speaker_source':'google_meet_caption', 'speaker_match':'caption_text_match'}
        self.payload['segments'] = [
            {'start':0, 'end':1, 'text':'First\nline', 'speaker_attribution':'unavailable', 'speaker_coverage':True},
            {'start':1, 'end':2, 'text':'  Spaced text ', 'speaker_name':'x' * 121, **meet},
            {'start':2, 'end':3, 'text':'Last line', 'speaker_name':'Unsafe\u202ename', **meet},
            {'start':3, 'end':4, 'text':'Attendee', 'speaker_name':'Attendee',
             'speaker_source':'participant_list', 'speaker_match':'caption_text_match'},
            {'start':4, 'end':5, 'text':'No match', 'speaker_name':'Caption',
             'speaker_source':'teams_caption', 'speaker_match':'time_only',
             'speaker_attribution':'unavailable', 'speaker_coverage':0},
        ]
        result = self.post()
        self.assertEqual(result.status_code, 200, result.json)
        note_id = result.json['notes_url'].split('/')[-1]
        note = self.get('/delivery/meetings/' + note_id).json['meeting']
        self.assertEqual(note['transcript_text'], '[00:00:00] First\nline\n[00:00:01] Spaced text\n'
                         '[00:00:02] Last line\n[00:00:03] Attendee\n[00:00:04] No match')

    def test_manual_only_owner_and_list_before_complete(self):
        self.assertEqual(self.get('/delivery/meetings').json['meetings'], [])
        self.payload['calendar'] = None
        result = self.post(); self.assertEqual(result.status_code, 200, result.json)
        note_id = result.json['notes_url'].split('/')[-1]
        self.claims['email'] = 'nonattendee@northwind.example'
        self.assertEqual(self.get('/delivery/meetings').json['meetings'], [])
        self.assertEqual(self.get('/delivery/meetings/' + note_id).status_code, 404)

    def test_partial_index_failure_recovers_before_email(self):
        original = self.store.cas
        failed = [False]
        def cas(key, state, generation):
            if key.startswith('notes-index/') and not failed[0]:
                failed[0] = True
                raise RuntimeError('index outage')
            return original(key, state, generation)
        self.store.cas = cas
        self.assertEqual(self.post().status_code, 503)
        self.assertEqual(self.providers.sends, 0)
        self.assertEqual(self.post().status_code, 200)
        self.assertEqual(self.providers.creates, 1)
        self.assertEqual(self.providers.sends, 1)

    def test_pagination_and_invalid_index(self):
        self.assertEqual(self.get('/delivery/meetings?limit=101').status_code,400)
        self.assertEqual(self.get('/delivery/meetings?cursor=-1').status_code,400)
        from app import _index_key
        self.store.items[_index_key('owner@northwind.example')] = ({'meetings':[]},1)
        self.assertEqual(self.get('/delivery/meetings').status_code,503)

    def test_long_transcript_and_duplicate_cannot_replace(self):
        self.payload['segments'][0]['text'] = 'x' * 100000
        first = self.post(); self.assertEqual(first.status_code,200,first.json)
        note_id = first.json['notes_url'].split('/')[-1]
        self.claims['email'] = 'nonattendee@northwind.example'
        other = {**self.payload,'id':'8683e027-f581-40cb-b7c9-7be1c64d2320','segments':[{'text':'different'}]}
        second = self.post(other); self.assertTrue(second.json['suppressed_duplicate'])
        self.assertEqual(len(self.get('/delivery/meetings/' + note_id).json['meeting']['transcript_text']), 100000)
        self.assertEqual(self.providers.sends,1)

    def test_index_cas_race_preserves_other_meeting(self):
        from google.api_core.exceptions import PreconditionFailed
        from app import _index_key
        key = _index_key('owner@northwind.example')
        original = self.store.cas
        raced = [False]
        unrelated = 'reel_' + 'a' * 64
        def cas(name, state, generation):
            if name == key and not raced[0]:
                raced[0] = True
                original(key, {'meetings':{unrelated:['other']}}, generation)
                raise PreconditionFailed('concurrent writer')
            return original(name,state,generation)
        self.store.cas = cas
        self.assertEqual(self.post().status_code,200)
        index, _ = self.store.load(key)
        self.assertIn(unrelated, index['meetings'])
        self.assertEqual(len(index['meetings']), 2)

    def test_old_confirmed_receipt_is_not_backfilled(self):
        from app import digest_key
        receipt = {'verified':True,'page_id':'old','url':'https://notion.so/old','recipients':['owner@northwind.example'],'email_status':'confirmed','route':'private','suppressed_duplicate':False}
        key = 'occurrence/' + digest_key('calendar','uid','2026-11-10T10:00:00Z')
        self.store.items[key] = ({'recording_key':'previous','receipt':receipt},1)
        result = self.post()
        self.assertEqual(result.status_code,200,result.json)
        self.assertNotIn('notes_url', result.json)
        self.assertEqual(self.providers.sends,0)
        self.assertFalse(any(k.startswith('notes/') for k in self.store.items))

    def test_three_capture_owners_have_only_their_own_recording_ids(self):
        self.event['attendees'].append({'email':'third@northwind.example'})
        first = self.post(); self.assertEqual(first.status_code, 200, first.json)
        note_id = first.json['notes_url'].split('/')[-1]
        pairs = [('nonattendee@northwind.example','8683e027-f581-40cb-b7c9-7be1c64d2320'),('third@northwind.example','db8c5cd7-ac90-4784-8590-d44ab486bf4d')]
        for email, recording_id in pairs:
            self.claims['email'] = email
            result = self.post({**self.payload, 'id':recording_id, 'summary':'later capture'})
            self.assertEqual(result.status_code, 200, result.json)
            self.assertEqual(self.get('/delivery/meetings/' + note_id).json['meeting']['local_recording_ids'], [recording_id])
        self.claims['email'] = 'owner@northwind.example'
        self.assertEqual(self.get('/delivery/meetings/' + note_id).json['meeting']['local_recording_ids'], [self.payload['id']])
        self.assertEqual((self.providers.creates,self.providers.sends), (1,1))
        self.event['attendees'].append({'email':'late@northwind.example'})
        self.claims['email'] = 'late@northwind.example'
        denied = self.post({**self.payload,'id':'0b3b8223-0e19-4c7a-b0b8-abfe874cf6d3'})
        self.assertEqual(denied.status_code,403)
        self.assertNotIn('recipients', denied.json)
        self.assertNotIn('url', denied.json)
        self.assertEqual(self.get('/delivery/meetings').json['meetings'],[])
        self.assertEqual(self.get('/delivery/meetings/' + note_id).status_code,404)

    def test_expired_lease_stops_index_cas_retry(self):
        from google.api_core.exceptions import PreconditionFailed
        original = self.store.cas
        calls = []
        def cas(key, state, generation):
            if key.startswith('notes-index/'):
                calls.append(key)
                self.now += 700
                raise PreconditionFailed('race after lease expiry')
            return original(key,state,generation)
        self.store.cas = cas
        self.assertNotEqual(self.post().status_code,200)
        self.assertEqual(len(calls),1)
        self.assertEqual(self.providers.sends,0)

    def test_legacy_receipt_rejects_later_invitee_without_disclosing_receipt(self):
        from app import digest_key
        receipt = {'verified':True,'page_id':'secret-page','url':'https://notion.so/secret','recipients':['owner@northwind.example'],'email_status':'confirmed','route':'private'}
        key = 'occurrence/' + digest_key('calendar','uid','2026-11-10T10:00:00Z')
        self.store.items[key] = ({'recording_key':'previous','receipt':receipt},1)
        self.claims['email'] = 'nonattendee@northwind.example'
        result = self.post()
        self.assertEqual(result.status_code,403)
        self.assertNotIn('secret', str(result.json))
        self.assertNotIn('recipients', result.json)

    def test_receipt_with_missing_recipient_snapshot_fails_closed(self):
        from app import digest_key
        key = 'occurrence/' + digest_key('calendar','uid','2026-11-10T10:00:00Z')
        self.store.items[key] = ({'recording_key':'previous','receipt':{'url':'https://notion.so/secret'}},1)
        result = self.post()
        self.assertEqual(result.status_code,403)
        self.assertNotIn('secret', str(result.json))

    def test_legacy_pending_draft_is_not_sent_or_replaced(self):
        original = self.providers.find_email
        self.providers.find_email = lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError('offline'))
        self.assertEqual(self.post().status_code,503)
        for key,(state,generation) in list(self.store.items.items()):
            if key.startswith('occurrence/'):
                state.pop('notes_published', None)
                self.store.items[key] = (state,generation)
        self.providers.find_email = lambda *args, **kwargs: {'state':'draft','provider_draft_id':'legacy-draft'}
        result = self.post()
        self.assertNotEqual(result.status_code,200)
        self.assertEqual(self.providers.sends,0)
        self.assertEqual(self.providers.drafts,{})
        self.providers.find_email = original

    def test_legacy_sent_reconciles_without_claiming_new_link(self):
        self.providers.find_email = lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError('offline'))
        self.assertEqual(self.post().status_code,503)
        for key,(state,generation) in list(self.store.items.items()):
            if key.startswith('occurrence/'):
                state.pop('notes_published', None)
                state.pop('notes_url', None)
                self.store.items[key] = (state,generation)
        self.providers.find_email = lambda *args, **kwargs: {'state':'sent','provider_message_id':'legacy-sent'}
        # Pre-portal outboxes have neither a shared note nor a portal setting.
        for key in list(self.store.items):
            if key.startswith('notes/'):
                del self.store.items[key]
        with patch.dict(os.environ, {'REEL_NOTES_BASE_URL': ''}):
            result = self.post()
        self.assertEqual(result.status_code,200,result.json)
        self.assertNotIn('notes_url', result.json)
        self.assertEqual(self.providers.sends,0)


@patch.dict('os.environ', {
    'REEL_ORGANIZATION_DOMAIN': 'acme.example',
    'REEL_FIREBASE_PROJECT': 'acme-reel',
    'REEL_ALLOWED_ORIGINS': 'https://app.acme.example',
    'REEL_NOTES_BASE_URL': 'https://notes.acme.example/reel/',
    'NOTION_DELIVERY_OWNERS': 'owner@acme.example',
})
class OrganizationTests(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.providers = Providers()
        self.providers.create_draft = Mock(wraps=self.providers.create_draft)
        self.claims = {
            'iss': 'https://securetoken.google.com/acme-reel',
            'aud': 'acme-reel',
            'sub': 'owner',
            'email': 'owner@acme.example',
            'email_verified': True,
        }
        self.event = {
            'id': 'event',
            'iCalUID': 'uid',
            'summary': 'Customer review',
            'start': {'dateTime': '2026-11-10T10:00:00Z'},
            'attendees': [
                {'email': 'declined@ACME.EXAMPLE', 'responseStatus': 'declined'},
                {'email': 'unanswered@acme.example', 'responseStatus': 'needsAction'},
                {'email': 'external@example.com'},
                {'email': 'lookalike@acme.example.evil'},
                {'email': 'old-organization@northwind.example'},
            ],
            'organizer': {'email': 'owner@acme.example'},
        }
        self.payload = {
            'id': 'ee5ecec6-e403-4163-8f95-b503e3648c40',
            'title': 'Local title',
            'started_at': '2026-11-10T10:00:00Z',
            'attendees': ['forged@acme.example'],
            'summary': 'Notes',
            'segments': [{'start': 0, 'end': 1, 'text': 'Full transcript'}],
            'calendar': {
                'event_id': 'event',
                'ical_uid': 'uid',
                'occurrence_start': '2026-11-10T10:00:00Z',
            },
        }
        self.headers = {'Authorization': 'Bearer token'}
        selections = CalendarSelections()
        for name in ('owner', 'declined', 'unanswered'):
            selections.select(f'{name}@acme.example', self.claims['sub'])
        self.client = create_app(
            lambda token: self.claims, lambda email: Service([self.event]),
            store=self.store, calendar_store=selections, providers=self.providers, clock=lambda: 1000,
        ).test_client()

    def complete(self, payload=None):
        return self.client.post('/delivery/complete', json=payload or self.payload, headers=self.headers)

    def assert_recap(self, recipients, notes_url, *, blind=()):
        self.providers.create_draft.assert_called_once()
        message = self.providers.create_draft.call_args.args[1]
        self.assertEqual(message['To'], ', '.join(recipients))
        self.assertEqual(message.get('Bcc'), ', '.join(blind) if blind else None)
        for part in message.get_payload():
            body = part.get_payload(decode=True).decode()
            self.assertIn(notes_url, body)
            self.assertIn('Notes', body)
            self.assertNotIn('Full transcript', body)
            self.assertNotIn('drive.google.com', body)
        self.assertEqual(self.providers.sends, 1)

    def test_calendar_recap_and_shared_note_follow_configured_organization(self):
        result = self.complete()
        self.assertEqual(result.status_code, 200, result.json)
        recipients = ['declined@acme.example', 'owner@acme.example', 'unanswered@acme.example']
        self.assertEqual(result.json['recipients'], recipients)
        notes_url = result.json['notes_url']
        self.assertTrue(notes_url.startswith('https://notes.acme.example/reel#meetings/reel_'))
        self.assert_recap(['owner@acme.example'], notes_url, blind=[
            'declined@acme.example', 'external@example.com', 'lookalike@acme.example.evil',
            'old-organization@northwind.example', 'unanswered@acme.example'])

        listing_path = '/delivery/meetings'
        detail_path = listing_path + '/' + notes_url.rsplit('/', 1)[1]
        for email in recipients:
            with self.subTest(email=email):
                self.claims['email'] = email
                listing = self.client.get(listing_path, headers=self.headers)
                self.assertEqual(len(listing.json['meetings']), 1)
                detail = self.client.get(detail_path, headers=self.headers)
                self.assertEqual(detail.json['meeting']['transcript_text'], 'Full transcript')
        for email, status in [
            ('forged@acme.example', 404),
            ('external@example.com', 401),
            ('lookalike@acme.example.evil', 401),
            ('old-organization@northwind.example', 401),
        ]:
            with self.subTest(email=email):
                self.claims['email'] = email
                self.assertEqual(self.client.get(detail_path, headers=self.headers).status_code, status)

        self.claims['email'] = 'unanswered@acme.example'
        replay = self.complete({**self.payload, 'id': '8683e027-f581-40cb-b7c9-7be1c64d2320'})
        self.assertEqual(replay.status_code, 200, replay.json)
        self.assertTrue(replay.json['suppressed_duplicate'])
        self.assertEqual(self.providers.sends, 1)

    def test_wrong_firebase_audience_and_issuer_are_rejected(self):
        for claim, wrong in [
            ('aud', 'demo-reel'),
            ('iss', 'https://securetoken.google.com/demo-reel'),
        ]:
            with self.subTest(claim=claim), patch.dict(self.claims, {claim: wrong}):
                self.assertEqual(self.complete().status_code, 401)
        self.assertEqual(self.providers.creates, 0)
        self.assertEqual(self.complete().status_code, 200)

    def test_google_verifier_uses_configured_audience(self):
        claims = dict(self.claims, auth_time=100)
        account = dict(localId='owner', validSince='100', emailVerified=True, email=claims['email'])
        with patch('google.oauth2.id_token.verify_firebase_token', return_value=claims) as verify, \
                patch('reel_organization._team_account', return_value=account) as lookup:
            self.assertEqual(verify_firebase('token'), claims)
            lookup.assert_called_once_with('token')
            client = create_app(store=self.store).test_client()
            account['validSince'] = '101'
            response = client.get('/delivery/meetings', headers={'Authorization': 'Bearer token'})
            self.assertEqual(response.status_code, 401)
            self.assertNotIn('meetings', response.json)
        self.assertEqual(verify.call_args.kwargs['audience'], 'acme-reel')

    def test_cors_only_advertises_configured_origins(self):
        allowed = 'https://app.acme.example'
        for origin in [allowed, 'https://notes.acme.example', 'https://app.acme.example.evil',
                       'https://library.northwind.example']:
            response = self.client.options('/delivery/complete', headers={'Origin': origin})
            self.assertEqual(response.headers.get('Access-Control-Allow-Origin'), allowed if origin == allowed else None)

    def test_manual_recording_sends_and_shares_only_to_owner(self):
        result = self.complete({**self.payload, 'calendar': None})
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['route'], 'private')
        self.assertEqual(result.json['recipients'], ['owner@acme.example'])
        self.assert_recap(['owner@acme.example'], result.json['notes_url'])
        self.claims['email'] = 'forged@acme.example'
        note_id = result.json['notes_url'].rsplit('/', 1)[1]
        self.assertEqual(self.client.get('/delivery/meetings/' + note_id, headers=self.headers).status_code, 404)

    def test_two_internal_invitees_route_privately_even_with_matching_client_title(self):
        self.event['attendees'] = self.event['attendees'][:1]
        canonical = SimpleNamespace(
            _GENERIC_EMAIL_DOMAINS={'gmail.com'},
            _extract_title_company_part=lambda title: title,
            _pipedrive_search_person=lambda email: [],
            NOTION_COMPANY_CALLS_DATA_SOURCE_ID='company-source',
        )
        clients = [{'name': self.event['summary'], 'notion_page_id': 'client', 'email_domains': ['acme.example']}]
        self.providers.choose_route = lambda *args: choose_route(canonical, *args, clients=clients)
        result = self.complete()
        self.assertEqual(result.status_code, 200, result.json)
        self.assertEqual(result.json['route'], 'private')
        self.assertEqual(result.json['recipients'], ['declined@acme.example', 'owner@acme.example'])

    def test_invalid_notes_url_stops_delivery_before_email(self):
        for url in ('', 'http://notes.acme.example'):
            with self.subTest(url=url), patch.dict(os.environ, {'REEL_NOTES_BASE_URL': url}):
                self.assertEqual(self.complete().status_code, 503)
                self.providers.create_draft.assert_not_called()
                self.assertEqual(self.providers.sends, 0)
                self.assertEqual(self.client.get('/delivery/meetings', headers=self.headers).json['meetings'], [])
        self.assertEqual(self.complete().status_code, 200)
        self.assertEqual(self.providers.sends, 1)

class CloudSlackRetryTests(unittest.TestCase):
    setUp = OrchestrationTests.setUp
    def test_pending_ambiguous_dm_reconciles_on_duplicate_without_repeating_email(self):
        from slack_recaps import SlackError
        slack = Mock()
        slack.resolve_dm.return_value = 'DOWNER'
        slack.post_dm.side_effect = SlackError('transport_failure', uncertain=True)
        slack.find_dm.side_effect = [None, '1000.001']
        self.payload['calendar'] = None
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        first = deliver(*args, slack=slack, retry_slack=True)
        self.assertTrue(first['slack_retry_pending'])
        second = deliver(*args, slack=slack, retry_slack=True)
        self.assertFalse(second['slack_retry_pending'])
        self.assertEqual(second['slack'], {'sent': 1})
        self.assertEqual(slack.post_dm.call_count, 1)
        self.assertEqual(self.providers.creates, 1)
        self.assertEqual(self.providers.sends, 1)

    def test_existing_receipt_is_never_backfilled(self):
        self.payload['calendar'] = None
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        deliver(*args)
        slack = Mock()
        deliver(*args, slack=slack, retry_slack=True)
        slack.resolve_dm.assert_not_called()

    def test_transient_rejection_retries_once_without_repeating_email(self):
        from slack_recaps import SlackError
        slack = Mock()
        slack.resolve_dm.return_value = 'DOWNER'
        slack.post_dm.side_effect = [SlackError('ratelimited', retry_after=3), '1000.001']
        self.payload['calendar'] = None
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        first = deliver(*args, slack=slack, retry_slack=True)
        self.assertTrue(first['slack_retry_pending'])
        second = deliver(*args, slack=slack, retry_slack=True)
        self.assertFalse(second['slack_retry_pending'])
        self.assertEqual(second['slack'], {'sent': 1})
        self.assertEqual(slack.post_dm.call_count, 2)
        self.assertEqual(slack.post_dm.call_args_list[0].args[2], slack.post_dm.call_args_list[1].args[2])
        self.assertEqual(self.providers.sends, 1)

    def test_pending_receipt_does_not_authorize_another_recording_to_retry(self):
        from slack_recaps import SlackError
        slack = Mock()
        slack.resolve_dm.return_value = 'DOWNER'
        slack.post_dm.side_effect = SlackError('transport_failure', uncertain=True)
        slack.find_dm.return_value = None
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        self.assertTrue(deliver(*args, slack=slack, retry_slack=True, calendar_selection=lambda: ('primary',))['slack_retry_pending'])
        other = {**self.payload, 'id': 'be5ecec6-e403-4163-8f95-b503e3648c40'}
        result = deliver(other, *args[1:], slack=slack, retry_slack=True, calendar_selection=lambda: ('primary',))
        self.assertTrue(result['suppressed_duplicate'])
        self.assertEqual(slack.post_dm.call_count, 2)
        self.assertEqual(self.providers.sends, 1)

    def test_cloud_defers_slack_until_after_confirmed_receipt(self):
        slack = Mock()
        slack.resolve_dm.return_value = 'DOWNER'
        slack.post_dm.return_value = '1000.001'
        self.payload['calendar'] = None
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        first = deliver(*args, slack=slack, retry_slack=True, defer_slack=True)
        self.assertTrue(first['verified'] and first['slack_retry_pending'])
        slack.resolve_dm.assert_not_called()
        second = deliver(*args, slack=slack, retry_slack=True)
        self.assertFalse(second['slack_retry_pending'])
        self.assertEqual(self.providers.sends, 1)

    def test_preexisting_sent_email_is_not_enrolled_for_slack(self):
        from app import digest_key
        self.payload['calendar'] = None
        identity = ('manual', self.claims['email'], self.payload['id'])
        recording_key = digest_key(self.claims['email'], self.payload['id'])
        key = 'occurrence/' + digest_key(*identity)
        initial_args = (self.payload, self.claims['email'], self.store, self.providers,
                        lambda owner: Service([self.event]), lambda: self.now)
        deliver(*initial_args)
        state, generation = self.store.load(key)
        del state['receipt']
        self.store.cas(key, state, generation)
        slack = Mock()
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        result = deliver(*args, slack=slack, retry_slack=True, defer_slack=True)
        self.assertNotIn('slack_retry_pending', result)
        slack.resolve_dm.assert_not_called()

    def test_preexisting_ambiguous_email_is_not_enrolled_for_slack(self):
        from app import digest_key
        self.payload['calendar'] = None
        identity = ('manual', self.claims['email'], self.payload['id'])
        key = 'occurrence/' + digest_key(*identity)
        args = (self.payload, self.claims['email'], self.store, self.providers,
                lambda owner: Service([self.event]), lambda: self.now)
        deliver(*args)
        state, generation = self.store.load(key)
        del state['receipt']
        state['email'] = {'state':'draft', 'provider_draft_id':'draft'}
        self.store.cas(key, state, generation)
        slack = Mock()
        result = deliver(*args, slack=slack, retry_slack=True, defer_slack=True)
        self.assertNotIn('slack_retry_pending', result)
        slack.resolve_dm.assert_not_called()
        self.assertEqual(self.providers.sends, 1)


class CanonicalOneOnOneTests(unittest.TestCase):
    def adapter(self, results=(), status=200):
        from providers import CanonicalProviders
        adapter = CanonicalProviders.__new__(CanonicalProviders)
        response = SimpleNamespace(status_code=status, json=lambda: {'results': list(results)})
        adapter.canonical = SimpleNamespace(
            requests=SimpleNamespace(post=Mock(return_value=response)), NOTION_API_BASE='https://api.notion.com/v1',
            NOTION_MOVE_API_VERSION='2026-03-11', NOTION_REQUEST_TIMEOUT_SECONDS=30,
            _notion_headers=lambda version: {'Notion-Version': version},
            _get_active_team_members=Mock(return_value=[{'name': 'Avery'}]),
            _detect_1on1_member=Mock(return_value={'name': 'Avery'}),
            _resolve_one_on_one_db=Mock(return_value=('db', 'avery-source')))
        return adapter

    @staticmethod
    def page(title):
        return {'properties': {'Name': {'title': [{'plain_text': title}]}}}

    def test_route_uses_the_teammates_recorded_database(self):
        adapter = self.adapter()
        self.assertEqual(adapter.one_on_one_route('Jordan / Avery', ['a', 'b']),
                         {'kind': 'one_on_one', 'data_source_id': 'avery-source'})
        adapter.canonical._resolve_one_on_one_db.side_effect = RuntimeError('no database')
        self.assertIsNone(adapter.one_on_one_route('Jordan / Avery', ['a', 'b']))
        adapter.canonical._detect_1on1_member.return_value = None
        self.assertIsNone(adapter.one_on_one_route('Jordan / Avery', ['a', 'b']))

    def test_unreadable_team_list_waits_instead_of_guessing(self):
        adapter = self.adapter()
        adapter.canonical._get_active_team_members.return_value = []
        with self.assertRaises(ProviderPending):
            adapter.one_on_one_route('Jordan / Avery', ['a', 'b'])

    def test_existing_page_with_the_same_title_counts_as_filed(self):
        route = {'kind': 'one_on_one', 'data_source_id': 'avery-source'}
        adapter = self.adapter([self.page('Other call'), self.page(' jordan /  Avery ')])
        self.assertTrue(adapter.one_on_one_filed(route, 'Jordan / Avery', '2026-11-19T15:30:00Z'))
        url = adapter.canonical.requests.post.call_args.args[0]
        self.assertTrue(url.endswith('/data_sources/avery-source/query'))
        self.assertFalse(self.adapter([self.page('Other call')]).one_on_one_filed(route, 'Jordan / Avery', '2026-11-19T15:30:00Z'))
        with self.assertRaises(ProviderPending):
            self.adapter(status=500).one_on_one_filed(route, 'Jordan / Avery', '2026-11-19T15:30:00Z')
