import type { Dictionary } from '../zh'
export const boot: Pick<Dictionary, 'boot' | 'onboarding'> = {
  boot: {
    desktopBootFailedWithMessage: (message: string) => `Desktop failed to start: ${message}`,
    errors: {
      desktopBootFailed: 'Desktop failed to start'
    },
    failure: {
      retry: 'Retry'
    }
  },
  onboarding: {
    presets: {
      relationship: ['Partner', 'Soulmate', 'Digital butler', 'Close friend', 'Pet', 'Companion'],
      personality: [
        'Gentle and caring',
        'Playful and active',
        'Cheerful',
        'Elegant and thoughtful',
        'Calm and rational',
        'Sharp-tongued and shy',
        'Mischievous and sweet',
        'Cool and reserved'
      ],
      biological_type: ['Human', 'Cat', 'Dog', 'Bird', 'Fish', 'Dragon'],
      speaking_style: [
        'Warm and friendly',
        'Playful and coy',
        'Calm and concise',
        'Light and lively',
        'Professional and direct'
      ],
      voice: [
        'Sweet female voice',
        'Gentle female voice',
        'Bright and youthful',
        'Cool and mature',
        'Calm male voice',
        'Rich male voice',
        'Energetic male voice',
        'Youthful male voice'
      ]
    },
    draftSaveFailed: 'Your draft is still in this window. Check your connection before continuing.',
    personaSaveFailed: 'Could not save these details. Check your answers and try again.',
    noPortrait: 'No avatar found. Generate one or use your own picture.',
    portraitHistoryFailed: 'Couldn’t load previous avatars',
    portraitSaved: 'Your avatar was saved. Reload to see the preview.',
    portraitUnknown: 'Your description is still here. Reload the avatar to check the result before trying again.',
    portraitRequired: 'Choose an avatar first.',
    bodyConfirmFailed: 'Could not confirm the full-body picture. Reload and try again.',
    fields: {
      name: { label: 'Companion name', placeholder: 'Enter a name' },
      biological_type: { label: 'Species or being', placeholder: 'Choose a type or describe it in your own words' },
      speaking_style: { label: 'Speaking style', placeholder: 'For example, concise, playful, or fond of metaphors' },
      voice: { label: 'Voice preference', placeholder: 'Describe the timbre, pace, or pitch' }
    },
    requiredField: (label: string) => `Enter a value for ${label.toLowerCase()}.`,
    steps: {
      meet: 'Meet your companion',
      confirm: 'Confirm the look',
      voice: 'Choose a voice',
      environment: 'Set the scene'
    },
    profileHint:
      'All fields are optional. You can add or edit these details later in Companion → Memories → My details.',
    profileSave: 'Save and start',
    profileSkip: 'Skip for now',
    profileCheckPending:
      'Your submission could not be confirmed. Check your saved details when the connection returns.',
    profileAlreadyComplete:
      'Setup is complete. You can review your saved details here and edit them later in My details.',
    enterApp: 'Get started',
    progressAria: 'Getting to know your companion',
    voiceTitle: 'Choose a voice for your companion',
    nextVoice: 'Continue choosing a voice',
    nextConfirm: 'Next: confirm the look',
    next: 'Next',
    previousQuestion: 'Previous question',
    skip: 'Skip',
    questionProgress: (index: number, total: number) => `Question ${index} of ${total}`,
    lockedHint: (label: string) => `“${label}” cannot be changed after the look is confirmed. Choose carefully.`,
    avatarLabel: 'Avatar',
    zoomAria: 'Enlarge',
    feedbackExample: 'For example: blond hair, green eyes, a scar across the forehead, a mechanical eye… (optional)',
    feedbackExampleRefine:
      'What looks off? For example: shorter hair, larger eyes, a gentler expression… (leave empty to regenerate)',
    refineDisabledByReference: 'Cannot refine with a reference image. Remove the reference first.',
    refineHint: 'Adjust the current avatar and keep everything else. Describe the change first.',
    refineAction: 'Refine',
    saveFailed: 'Could not save your answers. Try again.',
    resumeFailed: 'Could not read your saved progress. Try again.',
    retrying: 'Retrying…',
    stepVoice: 'Choose a voice',
    portraitGenerating: 'Creating the avatar…',
    portraitFailed: 'The avatar step could not finish',
    portraitBack: 'Back',
    portraitConfirm: 'Continue to full-body preview',
    portraitIdeaTitle: 'Imagine your companion',
    portraitIdeaHint:
      'Describe the face, hair, or colors you like and AI will draw the avatar. You can skip ahead if you have no idea yet.',
    portraitDescriptionLabel: 'Avatar description (optional)',
    referenceSummary: 'Add a reference image (optional)',
    referenceHint: 'Used as inspiration while generating. It does not become the avatar itself.',
    referenceAlt: 'Generated reference image',
    addReference: 'Add reference image',
    replaceReference: 'Replace reference image',
    removeReference: 'Remove',
    previousAvatarAlt: 'Previously created avatar',
    keepAvatar: 'Keep this avatar',
    confirmTitle: 'Confirm your companion’s avatar',
    defaultName: 'Companion',
    adjustSummary: 'Not quite right? Adjust the avatar',
    regenerate: 'Generate again',
    reload: 'Reload',
    shapeReferenceAlt: 'Appearance reference',
    shapeReferenceHint: 'Borrow the shape from this image',
    shapeReference: '+ Appearance reference',
    compositionReferenceAlt: 'Lighting and composition reference',
    compositionReferenceHint: 'Borrow the lighting and composition, keeping one visual style',
    compositionReference: '+ Lighting and composition reference',
    replaceCompositionReference: 'Replace composition reference',
    ownImageHint: 'Use a single character on a plain white background. Accepting it sets the avatar directly.',
    environmentTitle: 'Set the scene for your companion',
    environmentHint:
      'Describe the space your companion lives in, or upload a picture you like as the starting scene. You can also start with the default scene and change it later in Scenes.',
    environmentReadFailed: 'Could not load your scenes. Try again or use the default scene.',
    environmentChecking: 'Checking your scenes…',
    environmentExists: 'Your scene library has a scene. Continue setup, then open Scenes to check the result or retry.',
    environmentNotFound: 'No record of this submission was found in your scene library.',
    environmentContinue: 'Continue',
    environmentNotesLabel: 'Describe the scene you want',
    environmentNotesPlaceholder: 'For example: a sunlit wooden cabin with a bamboo grove outside the window…',
    environmentGenerate: 'Generate from description',
    environmentSkip: 'Use the default scene',
    environmentCreateFailed: 'The scene could not be created. Try again.'
  }
}
